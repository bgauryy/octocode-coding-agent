//! Native Rust streaming LLM provider engine, prompt-cache `PrefixStagger`,
//! and 429 `ProviderCooldownGate`.

#![cfg_attr(
    not(test),
    warn(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_possible_wrap
    )
)]
#![deny(clippy::print_stdout, clippy::print_stderr)]

pub mod cancellation;
pub mod stagger;
pub mod stream;
pub mod transport;

#[cfg(test)]
mod tests {
    use crate::cancellation::Cancellation;
    use crate::stagger::{PrefixStagger, ProviderCooldownGate};
    use crate::stream::{build_http_client, stream_turn};
    use octocode_core_contracts::messages::{
        AgentMessage, ModelEndpointConfig, ProviderWireApi, ToolDeclaration,
    };
    use serde_json::json;
    use std::collections::BTreeMap;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[tokio::test]
    async fn streams_anthropic_tool_use_and_fires_early_call_before_message_end() {
        let server = MockServer::start().await;
        let sse = concat!(
            "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":50,\"cache_read_input_tokens\":100,\"cache_creation_input_tokens\":0}}}\n\n",
            "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"read\"}}\n\n",
            "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"path\\\":\\\"src/lib.rs\\\"}\"}}\n\n",
            "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
            "data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"Checking file.\"}}\n\n",
            "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":18}}\n\n"
        );
        Mock::given(method("POST"))
            .and(path("/v1/messages"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("content-type", "text/event-stream")
                    .set_body_string(sse),
            )
            .mount(&server)
            .await;

        let http = reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap_or_else(|_| build_http_client().unwrap_or_default());
        let endpoint = ModelEndpointConfig {
            api: ProviderWireApi::AnthropicMessages,
            url: format!("{}/v1/messages", server.uri()),
            model: "claude-sonnet-4-5".to_owned(),
            provider: "anthropic".to_owned(),
            headers: BTreeMap::new(),
            max_tokens: Some(1024),
            temperature: None,
            prompt_cache_key: None,
            cache_retention: None,
        };
        let mut early = Vec::new();
        let mut deltas = 0_usize;
        let turn = stream_turn(
            &http,
            &endpoint,
            "System.",
            &[AgentMessage::user("Inspect")],
            &[ToolDeclaration {
                name: "read".to_owned(),
                description: "Read".to_owned(),
                parameters: json!({"type": "object"}),
                read_only_hint: true,
            }],
            &Cancellation::new(),
            |_| deltas += 1,
            |call| early.push(call),
        )
        .await
        .unwrap_or_else(|err| panic!("unexpected error: {}", err.message));

        assert_eq!(early.len(), 1);
        assert_eq!(early[0].name, "read");
        assert_eq!(early[0].arguments["path"], "src/lib.rs");
        assert!(deltas >= 3);
        assert_eq!(turn.stop_reason, "toolUse");
        assert_eq!(turn.usage.input, 50);
        assert_eq!(turn.usage.cache_read, 100);
        assert_eq!(turn.usage.output, 18);
        assert_eq!(turn.usage.total_tokens, 168);
    }

    #[tokio::test]
    async fn streams_openai_responses_and_gemini_sse() {
        let server = MockServer::start().await;
        let responses_sse = concat!(
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"done\\nAll good.\"}\n\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":30,\"output_tokens\":6,\"input_tokens_details\":{\"cached_tokens\":10}}}}\n\n"
        );
        Mock::given(method("POST"))
            .and(path("/v1/responses"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("content-type", "text/event-stream")
                    .set_body_string(responses_sse),
            )
            .mount(&server)
            .await;

        let gemini_sse = "data: {\"candidates\":[{\"content\":{\"parts\":[{\"functionCall\":{\"name\":\"search\",\"args\":{\"q\":\"main\"}}}]}}],\"usageMetadata\":{\"promptTokenCount\":25,\"candidatesTokenCount\":5,\"cachedContentTokenCount\":5}}\n\n";
        Mock::given(method("POST"))
            .and(path("/v1beta/models/gemini:streamGenerateContent"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("content-type", "text/event-stream")
                    .set_body_string(gemini_sse),
            )
            .mount(&server)
            .await;

        let http = reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap_or_else(|_| build_http_client().unwrap_or_default());
        let cancel = Cancellation::new();

        let oai_turn = stream_turn(
            &http,
            &ModelEndpointConfig {
                api: ProviderWireApi::OpenaiResponses,
                url: format!("{}/v1/responses", server.uri()),
                model: "gpt-5-mini".to_owned(),
                provider: "openai".to_owned(),
                headers: BTreeMap::new(),
                max_tokens: None,
                temperature: None,
                prompt_cache_key: Some("grp-1".to_owned()),
                cache_retention: None,
            },
            "Sys",
            &[AgentMessage::user("go")],
            &[],
            &cancel,
            |_| {},
            |_| {},
        )
        .await
        .unwrap_or_else(|e| panic!("{}", e.message));
        assert_eq!(oai_turn.text, "done\nAll good.");
        assert_eq!(oai_turn.usage.input, 20);
        assert_eq!(oai_turn.usage.cache_read, 10);

        let gem_turn = stream_turn(
            &http,
            &ModelEndpointConfig {
                api: ProviderWireApi::GoogleGemini,
                url: format!(
                    "{}/v1beta/models/gemini:streamGenerateContent",
                    server.uri()
                ),
                model: "gemini-2.5-flash".to_owned(),
                provider: "google".to_owned(),
                headers: BTreeMap::new(),
                max_tokens: None,
                temperature: None,
                prompt_cache_key: None,
                cache_retention: None,
            },
            "Sys",
            &[AgentMessage::user("go")],
            &[],
            &cancel,
            |_| {},
            |_| {},
        )
        .await
        .unwrap_or_else(|e| panic!("{}", e.message));
        assert_eq!(gem_turn.tool_calls.len(), 1);
        assert_eq!(gem_turn.tool_calls[0].name, "search");
        assert_eq!(gem_turn.usage.cache_read, 5);
    }

    #[tokio::test]
    async fn prefix_stagger_holds_siblings_until_leader_warms_and_cooldown_gates() {
        let stagger = PrefixStagger::new();
        let cancel = Cancellation::new();
        let mut leader = stagger
            .acquire(Some("prefix-A"), Duration::from_secs(60), None, &cancel)
            .await
            .unwrap_or_else(|e| panic!("{e}"));

        let released = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();
        for _ in 0..16 {
            let st = stagger.clone();
            let c = cancel.clone();
            let count = Arc::clone(&released);
            handles.push(tokio::spawn(async move {
                let _p = st
                    .acquire(Some("prefix-A"), Duration::from_secs(60), None, &c)
                    .await
                    .unwrap_or_else(|e| panic!("{e}"));
                count.fetch_add(1, Ordering::SeqCst);
            }));
        }
        tokio::task::yield_now().await;
        assert_eq!(released.load(Ordering::SeqCst), 0);

        leader.mark_warm();
        for h in handles {
            let _ = h.await;
        }
        assert_eq!(released.load(Ordering::SeqCst), 16);

        let gate = ProviderCooldownGate::new();
        gate.note_rate_limit("anthropic", Duration::from_millis(20));
        assert!(gate.remaining("anthropic") > Duration::ZERO);
        gate.wait_ready("anthropic", 5, &cancel)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(gate.remaining("anthropic"), Duration::ZERO);
    }

    #[tokio::test]
    async fn prefix_stagger_follower_gives_up_after_max_wait_on_a_stalled_leader() {
        let stagger = PrefixStagger::new();
        let cancel = Cancellation::new();
        let ttl = Duration::from_secs(60);
        // The leader holds the key and never warms it.
        let _leader = stagger
            .acquire(Some("prefix-B"), ttl, None, &cancel)
            .await
            .unwrap_or_else(|e| panic!("{e}"));

        let started = std::time::Instant::now();
        let follower = stagger
            .acquire(
                Some("prefix-B"),
                ttl,
                Some(Duration::from_millis(60)),
                &cancel,
            )
            .await;
        assert!(
            follower.is_ok(),
            "a follower past its wait limit goes ahead"
        );
        let waited = started.elapsed();
        assert!(waited >= Duration::from_millis(60), "waited {waited:?}");
        assert!(waited < Duration::from_secs(5), "waited {waited:?}");

        // Going ahead does not take the key: the leader still holds it for the next follower.
        let second = tokio::time::timeout(
            Duration::from_millis(30),
            stagger.acquire(Some("prefix-B"), ttl, None, &cancel),
        )
        .await;
        assert!(
            second.is_err(),
            "an unlimited follower still waits for the leader"
        );
    }

    #[tokio::test]
    async fn prefix_stagger_follower_with_a_wait_limit_still_waits_for_a_warming_leader() {
        let stagger = PrefixStagger::new();
        let cancel = Cancellation::new();
        let ttl = Duration::from_secs(60);
        let mut leader = stagger
            .acquire(Some("prefix-C"), ttl, None, &cancel)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        let st = stagger.clone();
        let c = cancel.clone();
        let follower = tokio::spawn(async move {
            st.acquire(Some("prefix-C"), ttl, Some(Duration::from_secs(30)), &c)
                .await
                .map(|_| ())
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(!follower.is_finished());
        leader.mark_warm();
        let done = tokio::time::timeout(Duration::from_secs(5), follower).await;
        assert!(matches!(done, Ok(Ok(Ok(())))));
    }
}

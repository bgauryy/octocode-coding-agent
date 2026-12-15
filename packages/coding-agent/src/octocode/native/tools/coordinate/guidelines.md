`coordinate` `list`: unknown recipients or path holders; `changes`: who last edited a failing untouched file.
{{#unless readOnly}}
Avoid deadlocks: lock all of a step's paths at once with a deadline; never wait on a peer while holding a lock; on mutual wait, release and message.
{{/unless}}

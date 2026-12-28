---
description: Verify a change by running it through its real entry point
argument-hint: "[scope]"
---

Verify ${@:-the change you just made} by running it, not by reading it.

1. Restate the goal in one sentence: what should now behave differently.
2. Run the changed behavior through its real entry point: the terminal, print or RPC mode, the web page, or a call of the library. A unit test alone does not count.
3. Try one edge case (empty, large, unusual input) and one failure (bad input, missing file, refused permission).
4. When you can, compare with the behavior before the change (a clean checkout, the previous release or recorded output).
5. Fix only what this change broke, then run it again.

Report what ran with its result, what you did not check and why. Do not call it verified beyond that.

# Assurance Profiles

Choose the lightest profile that gives enough confidence.

| Profile | Use When | Evidence |
| --- | --- | --- |
| Fast | Clear, low-risk work with stable existing checks. | Existing tests and a concise handoff. |
| Balanced | Normal implementation where some context gathering helps. | Relevant tests and durable evidence for the reviewer or next worker. |
| High-assurance | A wrong result is costly or difficult to reverse. | Independent checks for important claims and an operator gate when authority requires it. |
| Exploration | The right target or implementation path is uncertain. | A sourced decision with unknowns and tradeoffs. |
| Learning loop | The goal includes improving future workflows. | Captured run evidence and a comparison against a past run or baseline. |

Deterministic checks belong only where the target is stable before the run starts. If a command validates one imagined implementation path, use a rubric, artifact contract, or review node instead.

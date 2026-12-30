# Design
## Context
The owner harness owns history, quota and approval authority. The selected transcript is currently also the mutable input of the running turn.
## Goals / Non-Goals
Keep the selected conversation shared across the owner's devices. Allow concurrent work across conversations. Preserve the existing client protocol.
## Decisions
Capture a transcript and id at dispatch. Keep busy transcripts addressable until they can be archived. Preserve ordering per id and defer rollover until work drains. Tag personal stream events and filter at the gateway. Keep private approvals outside the visible transcript. Use a Temporal patch for history compatibility.
A page read is not a write. Report bounded path hints and count exploration separately from verified progress. Stop automatic re-delegation on a failed attempt.
## Risks / Trade-offs
Bound parallelism and retain quota checks. Validate the exact overlap and delayed completion with Temporal. Keep older clients compatible and avoid printing user content in diagnostics.

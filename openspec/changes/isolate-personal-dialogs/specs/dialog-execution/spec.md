# Spec Delta
## Purpose
Allow independent personal turns with one authenticated owner.
## ADDED Requirements
### Requirement: Preserve the source of each personal turn
The service SHALL process independent dialogs concurrently, order messages within each dialog and preserve approvals and access checks.
#### Scenario: Leave a running turn
- **WHEN** an owner opens B while A waits for a tool
- **THEN** B can answer before A finishes and only A receives the delayed answer and artifacts
- **AND** the owner is notified without copying the answer to B
#### Scenario: Read another user's dialog
- **WHEN** a caller supplies another owner's identity
- **THEN** the workflow denies the read or switch

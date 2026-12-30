## ADDED Requirements

### Requirement: Scoped projects
Meridian SHALL allow editors and owners to opt a device project into one space and withdraw it.
#### Scenario: Discovery
- **WHEN** a teammate opens the project list
- **THEN** only active projects of authorized members in that space are returned without local paths or credentials

### Requirement: Durable delegation
Meridian SHALL bind each task to its tenant, original space thread, author and target project.
#### Scenario: Offline recipient
- **WHEN** a task is submitted while its developer is offline
- **THEN** the developer can retrieve it after reconnect and can decline, ask a question or accept it once
#### Scenario: Revocation
- **WHEN** either participant loses edit access
- **THEN** execution is denied

### Requirement: Local consent
The desktop client SHALL require local confirmation for the exact task revision and use the selected provider in a separate checkout.
#### Scenario: Codex
- **WHEN** the developer confirms a queued task
- **THEN** a single Codex session receives the explicit brief and clarifications via a scoped stdio MCP tool without Meridian credentials or thread history

### Requirement: Review
Meridian SHALL keep raw output local and require explicit publication.
#### Scenario: Delivery
- **WHEN** the developer reviews and publishes a summary
- **THEN** the summary appears on the original thread's task card

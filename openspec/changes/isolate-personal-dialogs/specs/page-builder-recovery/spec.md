# Spec Delta
## Purpose
Keep page generation within a bounded number of fruitless calls.
## ADDED Requirements
### Requirement: Bound exploration
The builder SHALL expose available editable paths and stop repeated read failures without automatically launching another build.
#### Scenario: Missing source
- **WHEN** a builder guesses unavailable source files
- **THEN** it receives the actual editable paths and instructions for creating missing files
- **AND** repeated failures without progress stop the attempt and preserve a resumable draft when available

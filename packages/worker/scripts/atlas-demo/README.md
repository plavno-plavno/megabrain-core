# Meridian0 English demo

Open **Meridian0 Demo (EN)** on the configured workstation or run `megabrain-client/scripts/demo-en.sh` from the workspace root. The demo uses a separate Electron profile under `~/.local/share/meridian0-demo-en`. The regular stand keeps its own conversations and sign-in.

Start with **Atlas Launch → Can we promise delivery on 12 May?** Open the campaign brief and the delivery schedule from the conversation. Select the Atlas agent with @ and ask “Draft a partner update without promising a delivery date.” Operations covers regional shortages and Customer Success covers pilot adoption.

## Recreating the local sample data

Use the [local stand](../../../../docs/runbook/dev-stack.md) with tenant `acme`, a working personal assistant, the configured DeepSeek Flash connection and the local demo employee password. From this directory run the following commands.

```sh
node setup.mjs
node chats.mjs
node spaces.mjs
node verify.mjs
```

Setup creates fictional team members, a demo role and the Atlas agent. Sign in as `mia@atlas.example` using the local Cortex setting `CORTEX_DEMO_EMPLOYEE_PASSWORD`. Sam and Alex have no passwords. The chat and space scripts use the configured models for real responses and consume tokens. Allow the agents to finish before verification. The scripts preserve existing examples and stop if the expected opening messages differ.

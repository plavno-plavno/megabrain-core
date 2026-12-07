#!/usr/bin/env node
// Команды процедуры выката (docs/runbook/deploy.md):
//   rollout status   <deployment> <buildId>   — сколько идущих workflow закреплено за версией
//   rollout current  <deployment> <buildId>   — сделать версию текущей (дождавшись её воркеров)
//   rollout wake     <deployment> <buildId>   — пакетный «будильник» всем идущим workflow версии
//   rollout drain    <deployment> <buildId>   — будильник и ожидание, пока на версии не останется workflow
import { setTimeout as delay } from "node:timers/promises";
import { Client, Connection } from "@temporalio/client";
import {
  countRunningOnVersion,
  setCurrentDeploymentVersion,
  waitForDeploymentVersion,
  wakeWorkflowsOnVersion,
} from "./deployment-admin.js";

const [command, deploymentName, buildId] = process.argv.slice(2);
if (!command || !deploymentName || !buildId) {
  console.error("usage: rollout <status|current|wake|drain> <deployment> <buildId>");
  process.exit(2);
}
const namespace = process.env.MB_TENANT;
if (!namespace) {
  console.error("MB_TENANT is required");
  process.exit(2);
}
const address = process.env.TEMPORAL_ADDRESS ?? "127.0.0.1:7233";
const client = new Client({ connection: await Connection.connect({ address }), namespace });
const version = { deploymentName, buildId };
try {
  switch (command) {
    case "status":
      console.log(`running on ${deploymentName}:${buildId}: ${await countRunningOnVersion(client, version)}`);
      break;
    case "current":
      await waitForDeploymentVersion(client, namespace, version);
      await setCurrentDeploymentVersion(client, namespace, version);
      console.log(`current version of ${deploymentName} is ${buildId}`);
      break;
    case "wake":
      console.log(`woken: ${await wakeWorkflowsOnVersion(client, version)}`);
      break;
    case "drain": {
      const timeoutMs = Number(process.env.MB_DRAIN_TIMEOUT_MS ?? 600_000);
      const deadline = Date.now() + timeoutMs;
      console.log(`woken: ${await wakeWorkflowsOnVersion(client, version)}`);
      for (;;) {
        const left = await countRunningOnVersion(client, version);
        console.log(`running on ${deploymentName}:${buildId}: ${left}`);
        if (left === 0) break;
        if (Date.now() > deadline) {
          console.error("drain timed out");
          process.exitCode = 1;
          break;
        }
        await delay(5_000);
      }
      break;
    }
    default:
      console.error(`unknown command ${command}`);
      process.exitCode = 2;
  }
} finally {
  await client.connection.close();
}

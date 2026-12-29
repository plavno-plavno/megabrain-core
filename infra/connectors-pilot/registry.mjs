// Use the sibling Cortex checkout's registry, API guard, TypeORM models and audit service.
// Only the signed-in identities and membership are synthetic.
import { createRequire } from "node:module";
import { fileURLToPath, URL } from "node:url";

export async function startRegistry(url, tenant, token, defer) {
  const root = fileURLToPath(new URL("../../../megabrain-cortex/", import.meta.url));
  const req = createRequire(root + "package.json");
  req("ts-node").register({ project: root + "tsconfig.json", transpileOnly: true });
  const paths = req("tsconfig-paths");
  const config = paths.loadConfig(root);
  if (config.resultType !== "success") throw new Error("Missing Cortex paths");
  defer(paths.register({ baseUrl: config.absoluteBaseUrl, paths: config.paths }));
  const { DataSource } = req("typeorm");
  const { Test } = req("@nestjs/testing");
  const { FastifyAdapter } = req("@nestjs/platform-fastify");
  const { ConfigService } = req("@nestjs/config");
  const { RegistryService } = req("./src/modules/connectors/registry.service.ts");
  const { ConnectorSettings, ConnectorSource } = req("./src/modules/connectors/registry.entity.ts");
  const { InternalConnectorsController } = req("./src/modules/connectors/registry.module.ts");
  const { AuditService } = req("./src/modules/audit/audit.service.ts");
  const { AuditRecord } = req("./src/modules/audit/audit-record.entity.ts");
  const { TechnicalAccountsService } = req("./src/modules/technical-accounts/technical-accounts.service.ts");
  const { SpacesService } = req("./src/modules/spaces/spaces.service.ts");
  const db = await new DataSource({
    type: "postgres",
    url,
    schema: "pilot_registry",
    entities: [ConnectorSettings, ConnectorSource, AuditRecord],
  }).initialize();
  defer(() => db.destroy());
  await db.query("CREATE SCHEMA pilot_registry");
  await db.synchronize();
  const module = await Test.createTestingModule({
    controllers: [InternalConnectorsController],
    providers: [
      RegistryService,
      AuditService,
      { provide: DataSource, useValue: db },
      { provide: ConfigService, useValue: { getOrThrow: () => tenant } },
      {
        provide: TechnicalAccountsService,
        useValue: { authenticate: (value) => (value === token ? { permissions: ["internal:connectors"] } : null) },
      },
      {
        provide: SpacesService,
        useValue: {
          internalGetMember: (space, user) => ({ role: space === "pilot" && user === "user:7" ? "editor" : "none" }),
        },
      },
    ],
  }).compile();
  const app = module.createNestApplication(new FastifyAdapter(), { logger: false });
  defer(() => app.close());
  await app.listen(0, "127.0.0.1");
  return { url: await app.getUrl(), registry: app.get(RegistryService), audit: () => db.manager.find(AuditRecord) };
}

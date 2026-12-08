import { SCOPES } from "@pstdio/pocketcoder-contracts";
import { z } from "zod";

export const httpsOrigin = z.url({ protocol: /^https$/ }).refine((value) => new URL(value).origin === value);
const issuerUrl = z.url({ protocol: /^https$/ }).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash;
});
const controllerOrigin = z.url({ protocol: /^https?$/ }).refine((value) => new URL(value).origin === value);

export const machineScopes = [
  "templates:read",
  "workspaces:create",
  "workspaces:read",
  "workspaces:cancel",
  "conversations:read",
  "logs:read",
] as const;

export const controllerKey = z.string().regex(/^pkt_[A-Za-z0-9_-]+$/);
const grant = z
  .strictObject({
    controller: controllerOrigin,
    principalId: z.uuid().transform((value) => value.toLowerCase()),
    templates: z
      .array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/))
      .min(1)
      .max(100),
    issuerKey: controllerKey.optional(),
    issuerKeyFile: z.string().startsWith("/").optional(),
    scopes: z
      .array(z.enum(SCOPES).exclude(["admin", "principals:admin", "keys:write"]))
      .min(1)
      .default([...machineScopes]),
  })
  .refine((value) => Boolean(value.issuerKey) !== Boolean(value.issuerKeyFile), {
    path: ["issuerKeyFile"],
    message: "Set exactly one of issuerKey and issuerKeyFile.",
  });
const tenant = grant
  .safeExtend({
    subject: z.string().min(1).max(255).optional(),
    email: z
      .email()
      .transform((value) => value.toLowerCase())
      .optional(),
  })
  .refine((value) => value.subject !== undefined || value.email !== undefined);
const machine = grant.safeExtend({
  tokenDigest: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.iso.datetime(),
});
const settings = z
  .strictObject({
    issuer: issuerUrl.optional(),
    clientId: z.string().min(1).max(255).optional(),
    publicOrigin: httpsOrigin.optional(),
    tenants: z.array(tenant),
    machines: z.array(machine).default([]),
  })
  .refine(
    (value) => Boolean(value.issuer && value.clientId) || (!value.issuer && !value.clientId && !value.tenants.length),
  );

export const connection = z.object({
  endpoint: controllerOrigin,
  token: controllerKey,
  expiresAt: z.iso.datetime(),
});

export type Connection = z.infer<typeof connection>;
export type Grant = z.infer<typeof grant>;
export const deviceLogin = connection.extend({ sessionToken: z.string().regex(/^pds_[A-Za-z0-9_-]{43}$/) });

export function parseSettings(input: unknown) {
  const result = settings.safeParse(input);
  if (!result.success) {
    throw new Error(`Invalid enrollment configuration at ${result.error.issues[0]?.path.join(".") || "root"}.`);
  }
  const { issuer, clientId, publicOrigin, tenants, machines } = result.data;
  const bindings = new Map(
    tenants.map((entry) => [entry.subject ? `subject:${entry.subject}` : `email:${entry.email}`, entry]),
  );
  const machineBindings = new Map(machines.map((entry) => [entry.tokenDigest, entry]));
  const enrolledEmails = tenants.flatMap((entry) => entry.email ?? []);
  if (bindings.size !== tenants.length || new Set(enrolledEmails).size !== enrolledEmails.length) {
    throw new Error("An identity may have only one account binding.");
  }
  if (machineBindings.size !== machines.length) throw new Error("A machine token may have only one account binding.");
  const principals = [...tenants, ...machines].map((entry) => entry.principalId);
  if (new Set(principals).size !== principals.length) {
    throw new Error("Each gateway identity needs a dedicated controller principal.");
  }
  return { issuer, clientId, publicOrigin, bindings, machineBindings };
}

export type EnrollmentSettings = ReturnType<typeof parseSettings>;

export function findEnrollment(settings: EnrollmentSettings, identity: { subject: string; email?: string }) {
  const subjectKey = `subject:${identity.subject}`;
  const key = settings.bindings.has(subjectKey) ? subjectKey : identity.email && `email:${identity.email}`;
  if (!key) return undefined;
  const binding = settings.bindings.get(key);
  if (!binding || (binding.email && binding.email !== identity.email)) return undefined;
  return { key: binding.subject ?? key, binding };
}

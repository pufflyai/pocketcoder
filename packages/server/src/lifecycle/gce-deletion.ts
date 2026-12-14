import { GoogleAuth } from "google-auth-library";

export function gceDeletionLookup(scope: string | undefined) {
  if (!scope) return undefined;
  if (!/^[a-z0-9-]+\/[a-z0-9-]+$/.test(scope)) throw new Error("Expected GCE project/zone");
  const [project, zone] = scope.split("/");
  const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/compute.readonly"] });
  const path = `projects/${project}/zones/${zone}`;
  return async (providerId: string) => {
    const name = providerId.split("/").at(-1);
    if (!name || !/^[a-z0-9-]+$/.test(name) || providerId !== `gce://${scope}/${name}`) return [];
    const target = `https://www.googleapis.com/compute/v1/${path}/instances/${name}`;
    const url = new URL(`https://compute.googleapis.com/compute/v1/${path}/operations`);
    url.searchParams.set("filter", `(operationType = "delete") (targetLink = "${target}")`);
    url.searchParams.set(
      "fields",
      "items(name,targetId,targetLink,operationType,status,insertTime,endTime,error,httpErrorStatusCode)",
    );
    const { data } = await auth.request<{ items?: unknown[] }>({ url, timeout: 5000, retry: false });
    return data.items ?? [];
  };
}

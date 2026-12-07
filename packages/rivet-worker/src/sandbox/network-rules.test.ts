import { expect, test } from "bun:test";
import { sandboxNetwork } from "./network-rules";

test("an unrestricted template lets the agent reach public addresses", () => {
  expect(sandboxNetwork({ mode: "unrestricted" })).toBe("allow");
});

test("a restricted template lets the agent resolve and reach only its listed domains and ports", () => {
  const policy = {
    mode: "restricted" as const,
    allow: [
      { domain: "api.example.com", ports: [443], allowPrivate: false },
      { domain: "*.cdn.example.com", ports: [80, 443], allowPrivate: false },
    ],
  };
  expect(sandboxNetwork(policy)).toEqual({
    default: "deny",
    rules: [
      {
        mode: "allow",
        patterns: [
          "dns://api.example.com",
          "tcp://api.example.com:443",
          "dns://*.cdn.example.com",
          "tcp://*.cdn.example.com:80",
          "tcp://*.cdn.example.com:443",
        ],
      },
    ],
  });
  expect(sandboxNetwork({ mode: "restricted", allow: [] })).toBe("deny");
});

import type { AcpRegistryAgent } from "./AcpRegistrySupport.ts";

const REGISTRY_ICON_BASE = "https://cdn.agentclientprotocol.com/registry/v1/latest";
const cdnIcon = (id: string) => `${REGISTRY_ICON_BASE}/${id}.svg`;

const SUPPLEMENTAL_ACP_AGENTS: ReadonlyArray<AcpRegistryAgent> = [
  {
    id: "deepseek-harness",
    name: "DeepSeek Harness",
    version: "0.2.2-rc.5",
    description: "DeepSeek AI open-source Cordis coding agent harness (dsh)",
    authors: ["DeepSeek AI"],
    license: "MIT",
    website: "https://www.deepseek.com",
    repository: "https://github.com/deepseek-ai/deepseek-harness",
    distribution: {
      npx: {
        package: "@deepseek-ai/dsh@0.2.2-rc.5",
        args: ["--profile", "acp"],
      },
    },
  },
  {
    id: "zcode",
    name: "ZCode",
    version: "0.105.0",
    description: "Z.ai / Zhipu AI GLM coding agent harness via ACP bridge",
    authors: ["Z.ai", "ZCode ACP Contributors"],
    license: "Apache-2.0",
    website: "https://z.ai",
    repository: "https://github.com/william0wang/zcode-acp",
    distribution: {
      npx: {
        package: "zcode-acp-server@0.105.0",
      },
    },
  },
  {
    id: "hermes",
    name: "Hermes Agent",
    version: "0.19.0",
    description: "Nous Research autonomous self-improving coding agent",
    authors: ["Nous Research"],
    license: "MIT",
    website: "https://nousresearch.com",
    repository: "https://github.com/NousResearch/hermes-agent",
    distribution: {
      uvx: {
        package: "hermes-agent==0.19.0",
        args: ["acp"],
      },
    },
  },
];

const OFFLINE_FALLBACK_ACP_AGENTS: ReadonlyArray<AcpRegistryAgent> = [
  {
    id: "kimi-code",
    name: "Kimi Code",
    version: "2.9.0",
    description: "Moonshot AI's next-gen coding agent",
    authors: ["Moonshot AI"],
    license: "MIT",
    website: "https://moonshotai.github.io/kimi-code/",
    repository: "https://github.com/MoonshotAI/kimi-code",
    icon: cdnIcon("kimi-code"),
    distribution: {
      npx: { package: "@moonshot-ai/kimi-code@2.9.0", args: ["acp"] },
    },
  },
  {
    id: "qwen-code",
    name: "Qwen Code",
    version: "0.29.4",
    description: "Alibaba's Qwen coding assistant",
    authors: ["Alibaba Qwen Team"],
    license: "Apache-2.0",
    website: "https://qwenlm.github.io/qwen-code-docs/en/users/overview",
    repository: "https://github.com/QwenLM/qwen-code",
    icon: cdnIcon("qwen-code"),
    distribution: {
      npx: { package: "@qwen-code/qwen-code@0.29.4", args: ["--acp", "--experimental-skills"] },
    },
  },
  {
    id: "minimax-code",
    name: "MiniMax Code",
    version: "0.8.2",
    description: "MiniMax Code AI coding agent with ACP support",
    authors: ["MiniMax"],
    license: "MIT",
    website: "https://agent.minimax.io",
    icon: cdnIcon("minimax-code"),
    distribution: {
      npx: { package: "@minimax-ai/code-acp@0.8.2", args: ["acp"] },
    },
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    version: "0.72.0",
    description: "Google's official CLI for Gemini",
    authors: ["Google"],
    license: "Apache-2.0",
    website: "https://geminicli.com",
    repository: "https://github.com/google-gemini/gemini-cli",
    icon: cdnIcon("gemini"),
    distribution: {
      npx: { package: "@google/gemini-cli@0.72.0", args: ["--acp"] },
    },
  },
  {
    id: "github-copilot-cli",
    name: "GitHub Copilot",
    version: "1.0.121",
    description: "GitHub's AI pair programmer",
    authors: ["GitHub"],
    license: "proprietary",
    website: "https://github.com/features/copilot/cli/",
    repository: "https://github.com/github/copilot-cli",
    icon: cdnIcon("github-copilot-cli"),
    distribution: {
      npx: { package: "@github/copilot@1.0.121", args: ["--acp"] },
    },
  },
  {
    id: "codebuddy-code",
    name: "Codebuddy Code",
    version: "2.189.0",
    description: "Tencent Cloud's official intelligent coding tool",
    authors: ["Tencent Cloud"],
    license: "Proprietary",
    website: "https://www.codebuddy.cn/cli/",
    icon: cdnIcon("codebuddy-code"),
    distribution: {
      npx: { package: "@tencent-ai/codebuddy-code@2.189.0", args: ["--acp"] },
    },
  },
  {
    id: "goose",
    name: "goose",
    version: "1.61.1",
    description: "A local, extensible, open source AI agent that automates engineering tasks",
    authors: ["Block"],
    license: "Apache-2.0",
    website: "https://block.github.io/goose/",
    repository: "https://github.com/block/goose",
    icon: cdnIcon("goose"),
    distribution: {
      binary: {
        "darwin-aarch64": {
          archive:
            "https://github.com/block/goose/releases/download/v1.61.1/goose-aarch64-apple-darwin.tar.bz2",
          cmd: "./goose",
          args: ["acp"],
          sha256: "1da551c55be746369e4af58bc6eb5e9dd67fb5ce682cb8683246e0c7dda1d0dc",
        },
        "darwin-x86_64": {
          archive:
            "https://github.com/block/goose/releases/download/v1.61.1/goose-x86_64-apple-darwin.tar.bz2",
          cmd: "./goose",
          args: ["acp"],
          sha256: "3887fe49b549d517cd3518ab55ae2a5257ba11a3d4664fa1c3adf49197b2f585",
        },
        "linux-aarch64": {
          archive:
            "https://github.com/block/goose/releases/download/v1.61.1/goose-aarch64-unknown-linux-gnu.tar.bz2",
          cmd: "./goose",
          args: ["acp"],
          sha256: "57a5480c7d71c49fb1e1153bb24f08511c2b58cb467babd7659b7020967a4067",
        },
        "linux-x86_64": {
          archive:
            "https://github.com/block/goose/releases/download/v1.61.1/goose-x86_64-unknown-linux-gnu.tar.bz2",
          cmd: "./goose",
          args: ["acp"],
          sha256: "34cd9a484a15564d3f462843359d24e4964ae328be3625024003d29f318e586c",
        },
        "windows-x86_64": {
          archive:
            "https://github.com/block/goose/releases/download/v1.61.1/goose-x86_64-pc-windows-msvc.zip",
          cmd: "./goose-package\\goose.exe",
          args: ["acp"],
          sha256: "960d884257d107fafb5dd46170ade1dc07cfd9d0e5562949e9b1d8a31cf14055",
        },
      },
    },
  },
  {
    id: "cline",
    name: "Cline",
    version: "3.0.76",
    description: "Autonomous coding agent CLI",
    authors: ["Cline Bot Inc."],
    license: "Apache-2.0",
    website: "https://cline.bot/cli",
    repository: "https://github.com/cline/cline",
    icon: cdnIcon("cline"),
    distribution: {
      npx: { package: "cline@3.0.76", args: ["--acp"] },
    },
  },
  {
    id: "factory-droid",
    name: "Factory Droid",
    version: "1.28.0",
    description: "Factory Droid AI coding agent powered by Factory AI",
    authors: ["Factory AI"],
    license: "proprietary",
    website: "https://factory.ai/product/cli",
    icon: cdnIcon("factory-droid"),
    distribution: {
      npx: {
        package: "droid@1.28.0",
        args: ["exec", "--output-format", "acp-daemon"],
        env: {
          DROID_DISABLE_AUTO_UPDATE: "true",
          FACTORY_DROID_AUTO_UPDATE_ENABLED: "false",
        },
      },
    },
  },
];

export const BUILTIN_FALLBACK_ACP_AGENTS: ReadonlyArray<AcpRegistryAgent> = [
  ...SUPPLEMENTAL_ACP_AGENTS,
  ...OFFLINE_FALLBACK_ACP_AGENTS,
];

const BUILTIN_FALLBACK_IDS: ReadonlySet<string> = new Set(
  BUILTIN_FALLBACK_ACP_AGENTS.map((agent) => agent.id),
);

export function hasBuiltinFallbackAcpAgent(agentId: string): boolean {
  return BUILTIN_FALLBACK_IDS.has(agentId);
}

export function mergeSupplementalAcpAgents(
  upstream: ReadonlyArray<AcpRegistryAgent>,
): ReadonlyArray<AcpRegistryAgent> {
  const existingIds = new Set(upstream.map((agent) => agent.id));
  const missing = SUPPLEMENTAL_ACP_AGENTS.filter((agent) => !existingIds.has(agent.id));
  return missing.length === 0 ? upstream : [...upstream, ...missing];
}

import type { APICallError, ModelMessage } from "ai"
import { unique } from "remeda"
import type { JSONSchema } from "zod/v4/core"
import type { Provider } from "./provider"
import { ProviderThinking } from "./thinking"
import type { ModelsDev } from "./models-schemas"
import { PromptCachePolicy } from "./prompt-cache-policy"
import { supportsImageMediaType } from "./image-capability"
import { ModelLimit } from "@ericsanchezok/synergy-util/model-limit"

const BEDROCK_MAX_IMAGE_BYTES = 5 * 1024 * 1024

type Modality = NonNullable<ModelsDev.Model["modalities"]>["input"][number]

function mimeToModality(mime: string): Modality | undefined {
  if (mime.startsWith("image/")) return "image"
  if (mime.startsWith("audio/")) return "audio"
  if (mime.startsWith("video/")) return "video"
  if (mime === "application/pdf") return "pdf"
  return undefined
}

export namespace ProviderTransform {
  interface SchemaOptions {
    tool?: string
  }

  interface MessageOptions {
    systemCacheBreakpoint?: number
    lookAtAvailable?: boolean
    viewImageAvailable?: boolean
    profileID?: string
    mergeSystemMessages?: boolean
  }

  export function sanitizeSurrogates(content: string) {
    return content.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD")
  }

  function anthropicReplayable(options: unknown) {
    const anthropic = (options as { anthropic?: { signature?: unknown; redactedData?: unknown } } | undefined)
      ?.anthropic
    return typeof anthropic?.signature === "string" || typeof anthropic?.redactedData === "string"
  }

  function normalizeMessages(msgs: ModelMessage[], model: Provider.Model): ModelMessage[] {
    // Sanitize surrogate characters in all messages
    msgs = msgs.map((msg) => {
      if (typeof msg.content === "string") {
        msg.content = sanitizeSurrogates(msg.content)
        return msg
      }
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if ("text" in part && typeof (part as any).text === "string") {
            ;(part as any).text = sanitizeSurrogates((part as any).text)
          }
        }
      }
      return msg
    })

    // Anthropic and Bedrock reject messages with empty content
    if (model.api.npm === "@ai-sdk/anthropic" || model.api.npm === "@ai-sdk/amazon-bedrock") {
      msgs = msgs
        .map((msg) => {
          if (typeof msg.content === "string") {
            if (msg.content === "") return undefined
            return msg
          }
          if (!Array.isArray(msg.content)) return msg
          const filtered = msg.content.filter((part) => {
            if (part.type === "text" || part.type === "reasoning") {
              return part.text !== ""
            }
            return true
          })
          const replayable =
            model.api.npm === "@ai-sdk/anthropic"
              ? filtered.filter((part) => part.type !== "reasoning" || anthropicReplayable(part.providerOptions))
              : filtered
          if (replayable.length === 0) return undefined
          return { ...msg, content: replayable }
        })
        .filter((msg): msg is ModelMessage => msg !== undefined && msg.content !== "")
    }

    if (model.api.id.includes("claude")) {
      const scrub = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_")
      msgs = msgs.map((msg) => {
        if ((msg.role === "assistant" || msg.role === "tool") && Array.isArray(msg.content)) {
          msg.content.forEach((part) => {
            if ((part.type === "tool-call" || part.type === "tool-result") && "toolCallId" in part) {
              part.toolCallId = scrub(part.toolCallId)
            }
            return part
          })
        }
        return msg
      })
    }

    // Anthropic rejects assistant turns where tool_use blocks are followed by non-tool content
    if (["@ai-sdk/anthropic", "@ai-sdk/google-vertex/anthropic"].includes(model.api.npm)) {
      msgs = msgs.flatMap((msg) => {
        if (msg.role !== "assistant" || !Array.isArray(msg.content)) return [msg]
        const parts = msg.content
        const first = parts.findIndex((part) => part.type === "tool-call")
        if (first === -1) return [msg]
        if (!parts.slice(first).some((part) => part.type !== "tool-call")) return [msg]
        return [
          { ...msg, content: parts.filter((part) => part.type !== "tool-call") },
          { ...msg, content: parts.filter((part) => part.type === "tool-call") },
        ]
      })
    }

    if (
      model.providerID === "mistral" ||
      model.api.id.toLowerCase().includes("mistral") ||
      model.api.id.toLowerCase().includes("devstral")
    ) {
      const result: ModelMessage[] = []
      for (let i = 0; i < msgs.length; i++) {
        const msg = msgs[i]
        const nextMsg = msgs[i + 1]

        if ((msg.role === "assistant" || msg.role === "tool") && Array.isArray(msg.content)) {
          msg.content.forEach((part) => {
            if ((part.type === "tool-call" || part.type === "tool-result") && "toolCallId" in part) {
              // Mistral requires alphanumeric tool call IDs with exactly 9 characters
              const normalizedId = part.toolCallId
                .replace(/[^a-zA-Z0-9]/g, "") // Remove non-alphanumeric characters
                .substring(0, 9) // Take first 9 characters
                .padEnd(9, "0") // Pad with zeros if less than 9 characters

              part.toolCallId = normalizedId
            }
            return part
          })
        }

        result.push(msg)

        // Fix message sequence: tool messages cannot be followed by user messages
        if (msg.role === "tool" && nextMsg?.role === "user") {
          result.push({
            role: "assistant",
            content: [
              {
                type: "text",
                text: "Done.",
              },
            ],
          })
        }
      }
      return result
    }

    if (
      model.capabilities.interleaved &&
      typeof model.capabilities.interleaved === "object" &&
      model.capabilities.interleaved.field === "reasoning_content"
    ) {
      return msgs.map((msg) => {
        if (msg.role === "assistant" && Array.isArray(msg.content)) {
          const reasoningParts = msg.content.filter((part: any) => part.type === "reasoning")
          const reasoningText =
            reasoningParts.map((part: any) => part.text).join("") ||
            (msg.providerOptions as any)?.openaiCompatible?.reasoning_content ||
            ""

          // Filter out reasoning parts from content
          const filteredContent = msg.content.filter((part: any) => part.type !== "reasoning")

          // DeepSeek requires reasoning_content on ALL assistant messages in
          // thinking mode when tool calls are present in the conversation — even
          // if the current message produced no reasoning. Omitting it triggers:
          // "The reasoning_content in the thinking mode must be passed back to the API."
          return {
            ...msg,
            content: filteredContent,
            providerOptions: {
              ...msg.providerOptions,
              openaiCompatible: {
                ...(msg.providerOptions as any)?.openaiCompatible,
                reasoning_content: reasoningText,
              },
            },
          }
        }

        return msg
      })
    }

    return msgs
  }

  function isRuntimeContextMessage(msg: ModelMessage): boolean {
    if (typeof msg.content === "string") return msg.content.includes("<runtime-context>")
    if (!Array.isArray(msg.content)) return false
    return msg.content.some(
      (part) =>
        (part as { type: string; text?: string }).type === "text" &&
        (part as { text?: string }).text?.includes("<runtime-context>"),
    )
  }

  function applyCaching(
    msgs: ModelMessage[],
    providerID: string,
    options?: MessageOptions & { layout?: PromptCachePolicy.Layout },
  ): ModelMessage[] {
    let selected: ModelMessage[]
    if (options?.systemCacheBreakpoint === undefined) {
      // The legacy fallback never receives a resolved layout, so runtime
      // context messages are filtered positionally here as well: a volatile
      // <runtime-context> tail must stay outside every cache breakpoint.
      const nonSystemTail = msgs.filter((msg) => msg.role !== "system" && !isRuntimeContextMessage(msg)).slice(-2)
      selected = [...msgs.filter((msg) => msg.role === "system").slice(0, 2), ...nonSystemTail]
    } else {
      const stable = [msgs.filter((msg) => msg.role === "system")[options.systemCacheBreakpoint]].filter(
        (msg) => msg !== undefined,
      )
      // In the late-user-context layout the volatile <runtime-context> user
      // message sits after history. A second breakpoint on the last history
      // message caches the append-only prefix; the runtime-context message
      // itself stays outside every breakpoint because it changes each turn.
      // The system layout keeps volatile late system blocks between the stable
      // system and history, so a history breakpoint could never be reused
      // across turns and only wastes cache-write cost.
      if (options?.layout === "late-user-context") {
        const nonSystem = msgs.filter((msg) => msg.role !== "system")
        const tail = nonSystem.slice(-2)
        const historyTail = tail.length === 2 && isRuntimeContextMessage(tail[1]) ? [tail[0]] : tail.slice(-1)
        selected = [...stable, ...historyTail]
      } else {
        selected = stable
      }
    }

    const providerOptions = {
      anthropic: {
        cacheControl: { type: "ephemeral" },
      },
      openrouter: {
        cacheControl: { type: "ephemeral" },
      },
      bedrock: {
        cachePoint: { type: "ephemeral" },
      },
      openaiCompatible: {
        cache_control: { type: "ephemeral" },
      },
    }

    for (const msg of unique(selected)) {
      const shouldUseContentOptions = providerID !== "anthropic" && Array.isArray(msg.content) && msg.content.length > 0

      if (shouldUseContentOptions) {
        const lastContent = msg.content[msg.content.length - 1]
        if (
          lastContent &&
          typeof lastContent === "object" &&
          lastContent.type !== "tool-approval-response" &&
          lastContent.type !== "tool-approval-request"
        ) {
          lastContent.providerOptions = {
            ...lastContent.providerOptions,
            ...providerOptions,
          }
          continue
        }
      }

      msg.providerOptions = {
        ...msg.providerOptions,
        ...providerOptions,
      }
    }

    return msgs
  }

  function unsupportedParts(msgs: ModelMessage[], model: Provider.Model, options?: MessageOptions): ModelMessage[] {
    return msgs.map((msg) => {
      if (msg.role !== "user" || !Array.isArray(msg.content)) return msg

      let hasSupportedImage = false
      const filtered = msg.content.map((part) => {
        if (part.type !== "file" && part.type !== "image") return part

        const attachment = attachmentInfo(part)
        if (!attachment) return part

        if (attachment.modality === "image" && attachment.dataUrl) {
          if (attachment.base64.length === 0) {
            return invalidImagePart()
          }
          if (
            model.api.npm === "@ai-sdk/amazon-bedrock" &&
            decodedByteLength(attachment.base64) > BEDROCK_MAX_IMAGE_BYTES
          ) {
            const name = attachment.filename ? `"${attachment.filename}"` : "image"
            const alternatives = [
              options?.viewImageAvailable
                ? "use view_image with a smaller local image when the active model supports image input"
                : undefined,
              options?.lookAtAvailable ? "use look_at for separate vision-model analysis" : undefined,
              "attach a smaller image",
            ].filter((item): item is string => !!item)
            const guidance =
              alternatives.length === 1
                ? alternatives[0]
                : `${alternatives.slice(0, -1).join(", ")}, or ${alternatives.at(-1)}`
            return {
              type: "text" as const,
              text: `[${name} was attached but not sent to Bedrock because it exceeds the 5MB image limit. ${guidance.charAt(0).toUpperCase()}${guidance.slice(1)}.]`,
            }
          }
        }

        if (
          attachment.modality === "image" &&
          model.capabilities.input.image &&
          !supportsImageMediaType(model, attachment.mime)
        ) {
          const name = attachment.filename ? `"${attachment.filename}"` : "image"
          const supported = model.capabilities.input.supportedImageMediaTypes?.join(", ") ?? ""
          const guidance = options?.lookAtAvailable
            ? " Use the look_at tool with the file's local path to analyze it."
            : ""
          return {
            type: "text" as const,
            text: `[${name} was attached as ${attachment.mime}, but this model only supports these image formats: ${supported}.${guidance}]`,
          }
        }
        if (model.capabilities.input[attachment.modality]) {
          hasSupportedImage = true
          return part
        }

        const name = attachment.filename ? `"${attachment.filename}"` : attachment.modality
        const guidance =
          attachment.modality === "image" && options?.lookAtAvailable
            ? " Use the look_at tool with the file's local path to analyze it."
            : ""
        return {
          type: "text" as const,
          text: `[${name} was attached but this model does not support ${attachment.modality} input.${guidance}]`,
        }
      })

      if (hasSupportedImage) {
        const hint = {
          type: "text" as const,
          text: "[The image(s) in this message are already embedded in the conversation context. You can analyze them directly without calling view_image.]",
        }
        return { ...msg, content: [hint, ...filtered] }
      }

      return { ...msg, content: filtered }
    })
  }

  function attachmentInfo(part: any):
    | {
        modality: Modality
        mime: string
        filename?: string
        dataUrl?: string
        base64: string
      }
    | undefined {
    if (part.type === "image") {
      const imageStr = part.image.toString()
      const data = parseDataUrl(imageStr)
      return {
        modality: "image",
        mime: data?.mime ?? imageStr.split(";")[0].replace("data:", ""),
        dataUrl: data?.url,
        base64: data?.base64 ?? "",
      }
    }

    const mime = part.mediaType
    const modality = mimeToModality(mime)
    if (!modality) return undefined
    const fileData = part.data?.type === "url" ? String(part.data.url) : part.data
    const data = typeof fileData === "string" ? parseDataUrl(fileData) : undefined
    return {
      modality,
      mime,
      filename: part.filename,
      dataUrl: data?.url,
      base64: data?.base64 ?? "",
    }
  }

  function parseDataUrl(value: string) {
    const match = value.match(/^data:([^;]+);base64,(.*)$/)
    if (!match) return undefined
    return {
      url: value,
      mime: match[1],
      base64: match[2],
    }
  }

  function decodedByteLength(base64: string) {
    const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0
    return Math.floor((base64.length * 3) / 4) - padding
  }

  function invalidImagePart() {
    return {
      type: "text" as const,
      text: "ERROR: Image file is empty or corrupted. Please provide a valid image.",
    }
  }

  function mergeLeadingSystemMessages(msgs: ModelMessage[]): ModelMessage[] {
    const splitIndex = msgs.findIndex((msg) => msg.role !== "system")
    if (splitIndex <= 1) return msgs
    const contents = msgs
      .slice(0, splitIndex)
      .map((msg) => (typeof msg.content === "string" ? msg.content : messageTextContent(msg)))
    if (contents.some((content) => content === undefined)) return msgs
    return [{ role: "system", content: contents.join("\n\n") }, ...msgs.slice(splitIndex)]
  }

  function messageTextContent(msg: ModelMessage): string | undefined {
    if (!Array.isArray(msg.content)) return undefined
    const text = msg.content
      .map((part) => (part.type === "text" ? part.text : undefined))
      .filter((text): text is string => typeof text === "string")
      .join("\n\n")
    return text.length > 0 ? text : undefined
  }

  export function message(msgs: ModelMessage[], model: Provider.Model, options?: MessageOptions) {
    msgs = unsupportedParts(msgs, model, options)
    msgs = normalizeMessages(msgs, model)
    if (options?.mergeSystemMessages === true) {
      const merged = mergeLeadingSystemMessages(msgs)
      if (merged.length !== msgs.length) {
        // The leading system run collapsed into one message: the per-block
        // breakpoint index now points past the single merged block, which
        // would silently drop the system breakpoint entirely. Clamp it to 0
        // so the whole merged system block becomes the breakpoint unit.
        if (options.systemCacheBreakpoint !== undefined) options = { ...options, systemCacheBreakpoint: 0 }
        msgs = merged
      }
    }
    if (
      model.providerID === "anthropic" ||
      model.api.id.includes("anthropic") ||
      model.api.id.includes("claude") ||
      model.api.npm === "@ai-sdk/anthropic"
    ) {
      msgs = applyCaching(msgs, model.providerID, {
        ...options,
        layout: PromptCachePolicy.layout(model, options?.profileID),
      })
    }

    return msgs
  }

  export function temperature(model: Provider.Model) {
    const id = model.id.toLowerCase()
    if (id.includes("qwen3.5")) return 0.6
    if (id.includes("qwen")) return 0.55
    if (id.includes("claude")) return undefined
    if (id.includes("gemini")) return 1.0
    if (id.includes("glm-4.6")) return 1.0
    if (id.includes("glm-4.7")) return 1.0
    if (id.includes("minimax-m2")) return 1.0
    if (id.includes("kimi-k2")) {
      if (id.includes("thinking")) return 1.0
      return 0.6
    }
    return undefined
  }

  export function topP(model: Provider.Model) {
    const id = model.id.toLowerCase()
    if (id.includes("qwen3.5")) return 0.95
    if (id.includes("qwen")) return 1
    if (id.includes("minimax-m2")) {
      return 0.95
    }
    if (id.includes("gemini")) return 0.95
    return undefined
  }

  export function topK(model: Provider.Model) {
    const id = model.id.toLowerCase()
    if (id.includes("qwen3.5")) return 20
    if (id.includes("minimax-m2")) {
      if (id.includes("m2.1")) return 40
      return 20
    }
    if (id.includes("gemini")) return 64
    return undefined
  }

  const WIDELY_SUPPORTED_EFFORTS = ["low", "medium", "high"]
  const ROUTED_MODEL_EFFORT_FALLBACK = ["none", "minimal", ...WIDELY_SUPPORTED_EFFORTS, "xhigh"]
  // Anthropic extended thinking split into incompatible generations: 4.5-era and
  // earlier support only `enabled + budget_tokens`; 4.6 deprecates budget in favor
  // of `adaptive + effort`; 4.7+ reject `enabled` outright (HTTP 400).
  const ANTHROPIC_ADAPTIVE_EFFORTS = ["low", "medium", "high", "xhigh", "max"]
  const ANTHROPIC_DUAL_EFFORTS = ["low", "medium", "high", "max"]
  // API hard floor for budget_tokens and the text room we keep for the visible
  // answer. Source: extended-thinking docs, "Minimum of 1,024 tokens. The API
  // rejects smaller values." and "budget must leave room for the final response":
  // https://platform.claude.com/docs/en/build-with-claude/extended-thinking
  const ANTHROPIC_BUDGET_MIN = 1024
  const ANTHROPIC_TEXT_FLOOR = 1024
  // Ecosystem-stable anchors: opencode uses 16_000/31_999 for high/max
  // (https://github.com/anomalyco/opencode/blob/main/packages/opencode/src/provider/transform.ts)
  // and Claude Code defaults MAX_THINKING_TOKENS to 31_999
  // (https://code.claude.com/docs/en/env-vars). They also match the official
  // guidance to start complex tasks at 16k and avoid budgets beyond 32k.
  const ANTHROPIC_BUDGET_HIGH = 16_000
  const ANTHROPIC_BUDGET_MAX = 31_999

  type AnthropicThinkingGeneration = "adaptive" | "dual" | "budget"

  type AnthropicVersion = {
    major: number
    minor: number | undefined
  }

  // Parse an Anthropic API model id into a generation version. Handles both
  // id conventions:
  // - family-first: claude-opus-4-5, claude-opus-4.5, claude-opus-45 (legacy
  //   concatenated alias), claude-opus-4-20250514 (no minor + date suffix);
  // - family-last (3.x era): claude-3-7-sonnet-20250219, claude-3-haiku-20240307.
  // The major is single-digit so `claude-opus-41` parses as 4.1, never as
  // major 41; the lookahead stops at the date/@ suffix without consuming it.
  function anthropicVersion(apiID: string): AnthropicVersion | undefined {
    const id = apiID.toLowerCase()
    const familyFirst = /^claude-(opus|sonnet|haiku)-(\d)(?:[-.](\d{1,2})|(\d))?(?![a-z0-9.])/.exec(id)
    if (familyFirst) {
      return {
        major: Number(familyFirst[2]),
        minor:
          familyFirst[3] !== undefined
            ? Number(familyFirst[3])
            : familyFirst[4] !== undefined
              ? Number(familyFirst[4])
              : undefined,
      }
    }
    const familyLast = /^claude-(\d)(?:[-.](\d{1,2}))?-(opus|sonnet|haiku)(?![a-z0-9.])/.exec(id)
    if (familyLast) {
      return { major: Number(familyLast[1]), minor: familyLast[2] !== undefined ? Number(familyLast[2]) : undefined }
    }
    return undefined
  }

  function anthropicThinkingGeneration(model: Provider.Model): AnthropicThinkingGeneration {
    const version = anthropicVersion(model.api.id)
    if (!version) return "budget"
    if (version.major >= 5) return "adaptive"
    if (version.major === 4 && version.minor !== undefined && version.minor >= 7) return "adaptive"
    if (version.major === 4 && version.minor === 6) return "dual"
    return "budget"
  }

  function anthropicOutputCap(model: Provider.Model): number {
    const configured = model.limit.output || ModelLimit.OUTPUT_TOKEN_MAX
    const cap =
      model.limit.context && model.limit.context > 0 && configured >= model.limit.context
        ? Math.max(model.limit.context - ModelLimit.OUTPUT_TOKEN_HEADROOM, 1)
        : configured
    return Math.min(cap, ModelLimit.OUTPUT_TOKEN_MAX)
  }

  function anthropicBudgetVariants(envelope: number): Record<string, Record<string, any>> {
    if (envelope < ANTHROPIC_BUDGET_MIN + ANTHROPIC_TEXT_FLOOR) return {}
    const highBudget = Math.min(ANTHROPIC_BUDGET_HIGH, Math.max(ANTHROPIC_BUDGET_MIN, Math.floor(envelope / 2 - 1)))
    const maxBudget = Math.min(ANTHROPIC_BUDGET_MAX, Math.max(highBudget, envelope - ANTHROPIC_TEXT_FLOOR))
    const variants: Record<string, Record<string, any>> = {
      high: { thinking: { type: "enabled", budgetTokens: highBudget } },
    }
    if (maxBudget > highBudget) {
      variants.max = { thinking: { type: "enabled", budgetTokens: maxBudget } }
    }
    return variants
  }

  function anthropicPinnedToBudget(model: Provider.Model): boolean {
    const version = anthropicVersion(model.api.id)
    if (!version) return false
    // Opus 4.5 is the sole extended-only model that also supports effort
    // (docs: the only model where budget_tokens and output_config.effort combine).
    if (version.major === 4 && version.minor === 5 && model.api.id.toLowerCase().includes("opus")) return false
    return true
  }

  function modelIdentityTokens(model: Provider.Model) {
    return [model.id, model.api.id, model.family ?? ""].map((id) => id.toLowerCase())
  }

  function directProviderReasoningVariants(model: Provider.Model): Record<string, Record<string, unknown>> | undefined {
    const ids = modelIdentityTokens(model)
    const isMiniMax = ids.some((id) => id.includes("minimax"))
    const isKimi = ids.some((id) => id.includes("kimi"))
    const isKimiK3 = ids.some((id) => id === "k3" || id.includes("kimi-k3"))

    if (model.api.npm === "@ai-sdk/anthropic") {
      if (isKimi) {
        if (!isKimiK3 || model.capabilities.reasoningEfforts === undefined) return {}
        return effortVariants(model.capabilities.reasoningEfforts, (effort) => (effort === "max" ? {} : { effort }))
      }
      if (isMiniMax && ids.some((id) => id.includes("minimax-m3"))) {
        return { max: { thinking: { type: "adaptive" } } }
      }
      if (isMiniMax) return {}
    }

    if (model.api.npm === "@ai-sdk/openai-compatible" && isMiniMax) return {}
    return undefined
  }

  function effortVariants<T extends Record<string, unknown>>(
    efforts: readonly string[],
    options: (effort: string) => T,
  ): Record<string, T> {
    return Object.fromEntries(efforts.map((effort) => [effort, options(effort)]))
  }

  function azureEffortFallback(id: string) {
    const efforts = [...WIDELY_SUPPORTED_EFFORTS]
    if (id.includes("gpt-5-") || id === "gpt-5") efforts.unshift("minimal")
    return efforts
  }

  function openAIEffortFallback(model: Provider.Model) {
    const id = model.id.toLowerCase()
    if (id.includes("codex")) return [...WIDELY_SUPPORTED_EFFORTS]
    const efforts = [...WIDELY_SUPPORTED_EFFORTS]
    if (id.includes("gpt-5-") || id === "gpt-5") efforts.unshift("minimal")
    if (model.release_date >= "2025-11-13") efforts.unshift("none")
    if (model.release_date >= "2025-12-04") efforts.push("xhigh")
    return efforts
  }

  export function variants(model: Provider.Model): Record<string, Record<string, any>> {
    const variants = reasoningVariants(model)
    if (
      model.api.npm === "@ai-sdk/openai-compatible" &&
      model.api.id.toLowerCase().includes("deepseek") &&
      model.capabilities.reasoningOptions?.some((option) => option.type === "toggle")
    ) {
      for (const variant of Object.values(variants)) variant.thinking = { type: "enabled" }
    }
    const off = ProviderThinking.offOptions(model)
    return off ? { ...variants, off } : variants
  }

  // Anthropic Messages protocol user_id shape used for gateway channel
  // affinity: `user_<account>_account__session_<uuid>`. Third-party gateways
  // (New API class) extract the session segment to pin a conversation to one
  // upstream deployment, which is what makes prompt caches reachable across
  // turns. Claude Code sends real account+session UUIDs; any stable identity
  // works, so derive one from the Synergy session ID without leaking it.
  // Provenance: https://github.com/farion1231/cc-switch/issues/8235 and
  // https://docs.litellm.ai/docs/tutorials/claude_code_prompt_cache_routing
  // Local adaptation: deterministic v4-shaped UUID from sha256(sessionID),
  // synthetic account segment, no per-request entropy.
  export function sessionAssistantIdentity(sessionID: string): string {
    const digest = new Bun.CryptoHasher("sha256").update(sessionID).digest()
    digest[6] = (digest[6]! & 0x0f) | 0x40
    digest[8] = (digest[8]! & 0x3f) | 0x80
    const hex = [...digest.subarray(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")
    return `user_synergy_account__session_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
  }

  function reasoningVariants(model: Provider.Model): Record<string, Record<string, any>> {
    if (!model.capabilities.reasoning) return {}
    const directProviderVariants = directProviderReasoningVariants(model)
    if (directProviderVariants) return directProviderVariants

    const id = model.id.toLowerCase()
    const modelEfforts = model.capabilities.reasoningEfforts
    if (modelEfforts === undefined && (id.includes("deepseek") || id.includes("glm") || id.includes("mistral")))
      return {}

    switch (model.api.npm) {
      case "@openrouter/ai-sdk-provider":
        if (modelEfforts === undefined && !id.includes("gpt") && !id.includes("gemini-3") && !id.includes("grok-4"))
          return {}
        return effortVariants(modelEfforts ?? ROUTED_MODEL_EFFORT_FALLBACK, (effort) => ({ reasoning: { effort } }))

      // TODO: YOU CANNOT SET max_tokens if this is set!!!
      case "@ai-sdk/gateway":
        return effortVariants(modelEfforts ?? ROUTED_MODEL_EFFORT_FALLBACK, (reasoningEffort) => ({
          reasoningEffort,
        }))

      case "@ai-sdk/cerebras":
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/cerebras
      case "@ai-sdk/togetherai":
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/togetherai
      case "@ai-sdk/xai":
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/xai
      case "@ai-sdk/deepinfra":
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/deepinfra
      case "@ai-sdk/openai-compatible":
        return effortVariants(modelEfforts ?? WIDELY_SUPPORTED_EFFORTS, (reasoningEffort) => ({ reasoningEffort }))

      case "@ai-sdk/azure":
        // https://v5.ai-sdk.dev/providers/ai-sdk-providers/azure
        if (modelEfforts === undefined && id === "o1-mini") return {}
        return effortVariants(modelEfforts ?? azureEffortFallback(id), (reasoningEffort) => ({
          reasoningEffort,
          reasoningSummary: "auto",
          include: ["reasoning.encrypted_content"],
        }))
      case "@ai-sdk/openai":
        // https://v5.ai-sdk.dev/providers/ai-sdk-providers/openai
        if (modelEfforts === undefined && id === "gpt-5-pro") return {}
        return effortVariants(modelEfforts ?? openAIEffortFallback(model), (reasoningEffort) => ({
          reasoningEffort,
          reasoningSummary: "auto",
          include: ["reasoning.encrypted_content"],
        }))

      case "@ai-sdk/anthropic": {
        // https://v5.ai-sdk.dev/providers/ai-sdk-providers/anthropic
        const generation = anthropicThinkingGeneration(model)
        if (generation === "adaptive") {
          // 4.7+ (and 5.x) reject `enabled + budget_tokens` with HTTP 400;
          // adaptive + effort is the only accepted form. `display: summarized`
          // keeps thinking visible in the transcript (newer models default to omitted).
          return effortVariants(modelEfforts ?? ANTHROPIC_ADAPTIVE_EFFORTS, (effort) => ({
            thinking: { type: "adaptive", display: "summarized" },
            effort,
          }))
        }
        if (generation === "dual") {
          // 4.6 models: `enabled` still works but is deprecated; prefer adaptive + effort.
          return effortVariants(modelEfforts ?? ANTHROPIC_DUAL_EFFORTS, (effort) => ({
            thinking: { type: "adaptive" },
            effort,
          }))
        }
        // Budget generation (3.x-4.5): `enabled + budget_tokens` with a
        // text-safe split derived from the effective output cap. The SDK adds
        // budgetTokens back into wire max_tokens, so the budget is the thinking
        // allowance and the remainder is guaranteed visible-answer room.
        // Catalog effort declarations are trusted for unknown/unversioned ids
        // and for Opus 4.5 (docs: the sole extended-only model that also
        // supports effort); recognizable earlier generations stay on budgets.
        if (modelEfforts !== undefined && !anthropicPinnedToBudget(model)) {
          return effortVariants(modelEfforts, (effort) => ({ effort }))
        }
        return anthropicBudgetVariants(anthropicOutputCap(model))
      }

      case "@ai-sdk/amazon-bedrock":
        // https://v5.ai-sdk.dev/providers/ai-sdk-providers/amazon-bedrock
        return effortVariants(modelEfforts ?? WIDELY_SUPPORTED_EFFORTS, (maxReasoningEffort) => ({
          reasoningConfig: {
            type: "enabled",
            maxReasoningEffort,
          },
        }))

      case "@ai-sdk/google-vertex":
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/google-vertex
      case "@ai-sdk/google":
        // https://v5.ai-sdk.dev/providers/ai-sdk-providers/google-generative-ai
        if (id.includes("2.5")) {
          const budget = model.capabilities.reasoningOptions?.find((option) => option.type === "budget")
          const high = Math.min(16000, budget?.max ?? 16000)
          const max = Math.min(24576, budget?.max ?? 24576)
          return {
            ...(high >= (budget?.min ?? 0)
              ? {
                  high: {
                    thinkingConfig: {
                      includeThoughts: true,
                      thinkingBudget: high,
                    },
                  },
                }
              : {}),
            ...(max >= (budget?.min ?? 0)
              ? {
                  max: {
                    thinkingConfig: {
                      includeThoughts: true,
                      thinkingBudget: max,
                    },
                  },
                }
              : {}),
          }
        }
        {
          const levels = modelEfforts ?? (id.includes("3.1") ? ["low", "medium", "high"] : ["low", "high"])
          return effortVariants(levels, (thinkingLevel) => ({
            thinkingConfig: {
              includeThoughts: true,
              thinkingLevel,
            },
          }))
        }

      case "@ai-sdk/mistral":
        // https://v5.ai-sdk.dev/providers/ai-sdk-providers/mistral
        return {}

      case "@ai-sdk/cohere":
        // https://v5.ai-sdk.dev/providers/ai-sdk-providers/cohere
        return {}

      case "@ai-sdk/groq":
        // https://v5.ai-sdk.dev/providers/ai-sdk-providers/groq
        return effortVariants(modelEfforts ?? ["none", ...WIDELY_SUPPORTED_EFFORTS], (thinkingLevel) => ({
          includeThoughts: true,
          thinkingLevel,
        }))

      case "@ai-sdk/perplexity":
        // https://v5.ai-sdk.dev/providers/ai-sdk-providers/perplexity
        return {}
    }
    return {}
  }

  export function options(
    model: Provider.Model,
    sessionID: string,
    providerOptions?: Record<string, any>,
    profileID?: string,
  ): Record<string, any> {
    const result: Record<string, any> = {}
    const providerID = profileID ?? model.providerID

    if (model.api.npm === "@openrouter/ai-sdk-provider") {
      result["usage"] = {
        include: true,
      }
      if (model.api.id.includes("gemini-3")) {
        result["reasoning"] = { effort: "high" }
      }
    }

    if (providerID === "baseten") {
      result["chat_template_args"] = { enable_thinking: true }
    }

    if (PromptCachePolicy.usesSessionPromptCacheKey(model, providerOptions, profileID)) {
      result["promptCacheKey"] = sessionID
    }

    // Gateways that front Anthropic (New API and similar proxies) route by the
    // Claude Code protocol `metadata.user_id` session segment. Without it the
    // request splits across upstream caches and prompt cache reads stay zero.
    if (model.api.npm === "@ai-sdk/anthropic") {
      result["metadata"] = { userId: sessionAssistantIdentity(sessionID) }
    }

    // openai and providers using openai package should set store to false by default
    // to avoid item_reference lookups that fail on proxies/non-OpenAI backends
    if (providerID === "openai" || providerID === "openai-codex" || model.api.npm === "@ai-sdk/openai") {
      result["store"] = false
    }

    if (model.api.npm === "@ai-sdk/azure" || (providerID === "grok" && model.api.npm === "@ai-sdk/xai")) {
      // xAI Responses otherwise enables remote storage: https://ai-sdk.dev/providers/ai-sdk-providers/xai
      result["store"] = false
    }

    if (model.api.npm === "@ai-sdk/google" || model.api.npm === "@ai-sdk/google-vertex") {
      if (model.capabilities.reasoning) {
        result["thinkingConfig"] = {
          includeThoughts: true,
        }
        if (model.api.id.includes("gemini-3")) {
          result["thinkingConfig"]["thinkingLevel"] = "high"
        }
      }
    }

    if (model.api.id.includes("gpt-5") && !model.api.id.includes("gpt-5-chat")) {
      if (!model.api.id.includes("codex") && !model.api.id.includes("gpt-5-pro")) {
        // Only inject reasoningEffort for providers that support it natively.
        // @ai-sdk/openai-compatible proxies (e.g. LiteLLM) do not support reasoningEffort + tools
        // on /v1/chat/completions and will return a 400 error.
        if (model.api.npm === "@ai-sdk/openai" || model.api.npm === "@ai-sdk/azure") {
          if (providerID !== "openai-codex") {
            result["reasoningEffort"] = "medium"
            result["reasoningSummary"] = "auto"
          }
        }
      }

      // Only set textVerbosity for native openai/azure/copilot providers (Responses API feature).
      // @ai-sdk/openai-compatible proxies do not support this parameter.
      if (
        model.api.id.includes("gpt-5.") &&
        !model.api.id.includes("codex") &&
        !model.api.id.includes("-chat") &&
        providerID !== "azure" &&
        providerID !== "openai-codex" &&
        model.api.npm === "@ai-sdk/openai"
      ) {
        result["textVerbosity"] = "low"
      }
    }
    return result
  }

  export function smallOptions(model: Provider.Model, profileID?: string) {
    const providerID = profileID ?? model.providerID
    if (providerID === "openai-codex" || (providerID === "grok" && model.api.npm === "@ai-sdk/xai")) {
      return { store: false }
    }
    if (providerID === "openai" || model.api.npm === "@ai-sdk/openai") {
      if (model.api.id.includes("gpt-5")) {
        if (model.api.id.includes("5.") || model.api.id.includes("5-mini")) {
          return { store: false, reasoningEffort: "low" }
        }
        return { store: false, reasoningEffort: "minimal" }
      }
      return { store: false }
    }
    if (providerID === "google") {
      // gemini-3 uses thinkingLevel, gemini-2.5 uses thinkingBudget
      if (model.api.id.includes("gemini-3")) {
        return { thinkingConfig: { thinkingLevel: "minimal" } }
      }
      return { thinkingConfig: { thinkingBudget: 0 } }
    }
    if (providerID === "openrouter") {
      if (model.api.id.includes("google")) {
        return { reasoning: { enabled: false } }
      }
      return { reasoning: { effort: "minimal" } }
    }
    return {}
  }

  export function providerOptions(model: Provider.Model, options: { [x: string]: any }) {
    switch (model.api.npm) {
      case "@ai-sdk/openai":
        return {
          ["openai" as string]: options,
        }
      case "@ai-sdk/azure":
        // Azure delegates to OpenAIChatLanguageModel which reads from providerOptions["openai"],
        // but OpenAIResponsesLanguageModel checks "azure" first. Pass both.
        return { openai: options, azure: options }
      case "@ai-sdk/amazon-bedrock":
        return {
          ["bedrock" as string]: options,
        }
      case "@ai-sdk/anthropic":
        return {
          ["anthropic" as string]: options,
        }
      case "@ai-sdk/google-vertex":
      case "@ai-sdk/google":
        return {
          ["google" as string]: options,
        }
      case "@ai-sdk/gateway":
        return {
          ["gateway" as string]: options,
        }
      case "@ai-sdk/xai":
        return {
          ["xai" as string]: options,
        }
      case "@openrouter/ai-sdk-provider":
        return {
          ["openrouter" as string]: options,
        }
      default:
        return {
          [model.providerID]: options,
        }
    }
  }

  export function maxOutputTokens(
    npm: string,
    options: Record<string, any>,
    modelLimit: number,
    globalLimit: number,
    contextLimit?: number,
  ): number {
    let modelCap = modelLimit || globalLimit
    // Shared-context models (catalog output limit equals the context window)
    // enforce input + output together at request time. Reserve input headroom
    // so a raised default output cap cannot reject every nonempty prompt.
    if (contextLimit && contextLimit > 0 && modelCap >= contextLimit) {
      modelCap = Math.max(contextLimit - ModelLimit.OUTPUT_TOKEN_HEADROOM, 1)
    }
    const standardLimit = Math.min(modelCap, globalLimit)

    if (npm === "@ai-sdk/anthropic") {
      const thinking = options?.["thinking"]
      const budgetTokens = typeof thinking?.["budgetTokens"] === "number" ? thinking["budgetTokens"] : 0
      const enabled = thinking?.["type"] === "enabled"
      if (enabled && budgetTokens > 0) {
        // Return text tokens so that text + thinking <= model cap, preferring the standard text limit when possible.
        if (budgetTokens + standardLimit <= modelCap) {
          return standardLimit
        }
        return modelCap - budgetTokens
      }
    }

    return standardLimit
  }

  export function schema(model: Provider.Model, schema: JSONSchema.BaseSchema, options?: SchemaOptions) {
    /*
    if (["openai", "azure"].includes(providerID)) {
      if (schema.type === "object" && schema.properties) {
        for (const [key, value] of Object.entries(schema.properties)) {
          if (schema.required?.includes(key)) continue
          schema.properties[key] = {
            anyOf: [
              value as JSONSchema.JSONSchema,
              {
                type: "null",
              },
            ],
          }
        }
      }
    }
    */

    // Convert integer enums to string enums for Google/Gemini
    if (model.providerID === "google" || model.api.id.includes("gemini")) {
      const sanitizeGemini = (obj: any): any => {
        if (obj === null || typeof obj !== "object") {
          return obj
        }

        if (Array.isArray(obj)) {
          return obj.map(sanitizeGemini)
        }

        const result: any = {}
        for (const [key, value] of Object.entries(obj)) {
          if (key === "enum" && Array.isArray(value)) {
            // Convert all enum values to strings
            result[key] = value.map((v) => String(v))
            // If we have integer type with enum, change type to string
            if (result.type === "integer" || result.type === "number") {
              result.type = "string"
            }
          } else if (typeof value === "object" && value !== null) {
            result[key] = sanitizeGemini(value)
          } else {
            result[key] = value
          }
        }

        // Filter required array to only include fields that exist in properties
        if (result.type === "object" && result.properties && Array.isArray(result.required)) {
          result.required = result.required.filter((field: any) => field in result.properties)
        }

        if (result.type === "array" && result.items == null) {
          result.items = {}
        }

        return result
      }

      schema = sanitizeGemini(schema)
    }

    if (schema.type !== "object") {
      const received = Array.isArray(schema.type) ? schema.type.join("|") : (schema.type ?? "None")
      const label = options?.tool ? `Tool '${options.tool}'` : "Tool input schema"
      throw new Error(
        `${label} is invalid: function/tool parameters must be a top-level JSON Schema object. Received type "${received}". Avoid top-level z.union(...) or z.discriminatedUnion(...); wrap variants inside z.object(...) instead.`,
      )
    }

    return schema
  }

  export function error(providerID: string, error: APICallError) {
    let message = error.message
    if (providerID === "github-copilot" && message.includes("The requested model is not supported")) {
      return (
        message +
        "\n\nMake sure the model is enabled in your copilot settings: https://github.com/settings/copilot/features"
      )
    }

    return message
  }
}

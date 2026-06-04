import { SYSTEM_PROMPT } from "../prompts/systemPrompt";
import { ChatMessage } from "../types/chat";
import { ContextBuilder } from "./ContextBuilder";
import { OllamaChatMessage, OllamaService } from "./OllamaService";
import { ToolSystem } from "./ToolSystem";

interface AskOptions {
  input: string;
  model: string;
  temperature: number;
  maxContextTokens: number;
  embeddingModel: string;
}

interface PlanJson {
  plan?: unknown;
}

interface ReflectionJson {
  hasIssues?: unknown;
  improvedAnswer?: unknown;
}

export class AgentRunner {
  private history: ChatMessage[] = [];
  private static readonly MAX_TOOL_ITERATIONS = 6;
  private static readonly MAX_TOOL_REPAIR_RETRIES = 2;
  private static readonly MAX_HISTORY_MESSAGES = 12;
  private static readonly MAX_PLAN_STEPS = 8;
  private static readonly MIN_PLAN_STEPS = 1;

  constructor(
    private readonly ollama: OllamaService,
    private readonly contextBuilder: ContextBuilder,
    private readonly toolSystem: ToolSystem
  ) {}

  getHistory(): ChatMessage[] {
    return [...this.history];
  }

  async ask(opts: AskOptions, onToken: (chunk: string) => void): Promise<string> {
    const userMessage: ChatMessage = {
      id: crypto.randomUUID(),
      role: "user",
      content: opts.input,
      createdAt: Date.now()
    };
    this.history.push(userMessage);

    const context = await this.contextBuilder.buildContext({
      query: opts.input,
      maxTokens: opts.maxContextTokens,
      embeddingModel: opts.embeddingModel
    });

    const currentPrompt = this.currentPrompt(opts.input, context);
    const baseMessages: OllamaChatMessage[] = [
      this.systemMessage(),
      ...this.previousHistoryMessages(),
      { role: "user", content: currentPrompt }
    ];

    const planningResult = await this.buildPlan(baseMessages, opts.model, opts.temperature, opts.input);
    const executionSteps = planningResult.steps;

    const loopMessages: OllamaChatMessage[] = [
      ...baseMessages,
      {
        role: "assistant",
        content: `EXECUTION PLAN:\n${executionSteps.map((s, i) => `${i + 1}. ${s}`).join("\n")}`
      },
      {
        role: "user",
        content:
          `TOOL SCHEMAS (strict JSON schema-based format):\n${this.toolSystem.formatToolSchemaForModel()}\n\n` +
          `When calling a tool, return STRICT JSON only in this format:\n` +
          `{"tool":"readFile","arguments":{"path":"src/app.ts"}}\n` +
          `If no tool is needed, return exactly NO_TOOLS_NEEDED.`
      }
    ];

    const toolTrace: string[] = [];
    const executionTrace: string[] = [];

    for (let stepIndex = 0; stepIndex < executionSteps.length; stepIndex += 1) {
      const step = executionSteps[stepIndex];
      executionTrace.push(`STEP ${stepIndex + 1}: ${step}`);

      loopMessages.push({
        role: "user",
        content: `Execute step ${stepIndex + 1}/${executionSteps.length}: ${step}`
      });

      let iteration = 0;
      let repairRetries = 0;
      while (iteration < AgentRunner.MAX_TOOL_ITERATIONS) {
        const toolPlan = await this.ollama.chat({
          model: opts.model,
          messages: [
            ...loopMessages,
            {
              role: "user",
              content:
                "For the current step, decide whether tools are needed. Use strict JSON tool call format. If no tools are needed, output exactly NO_TOOLS_NEEDED."
            }
          ],
          temperature: opts.temperature
        });

        if (toolPlan.trim() === "NO_TOOLS_NEEDED") {
          loopMessages.push({ role: "assistant", content: toolPlan });
          break;
        }

        const parsed = this.toolSystem.parseStructuredToolCall(toolPlan);
        if (!parsed.call) {
          loopMessages.push({ role: "assistant", content: toolPlan });
          loopMessages.push({
            role: "user",
            content:
              `Tool call parse error: ${parsed.error ?? "unknown"}. ` +
              `Return corrected STRICT JSON tool call matching schema, or NO_TOOLS_NEEDED.`
          });
          toolTrace.push(
            [
              `STEP ${stepIndex + 1}, ITERATION ${iteration + 1}`,
              "MODEL TOOL PLAN:",
              toolPlan,
              `TOOL PARSE ERROR: ${parsed.error ?? "unknown"}`
            ].join("\n")
          );
          iteration += 1;
          continue;
        }

        const execution = await this.toolSystem.executeStructuredToolCall(parsed.call);
        if (!execution.ok) {
          loopMessages.push({ role: "assistant", content: toolPlan });
          loopMessages.push({
            role: "user",
            content:
              `Tool execution error: ${execution.output}. ` +
              `Return corrected STRICT JSON tool call matching schema, or NO_TOOLS_NEEDED.`
          });

          toolTrace.push(
            [
              `STEP ${stepIndex + 1}, ITERATION ${iteration + 1}`,
              "MODEL TOOL PLAN:",
              toolPlan,
              `TOOL EXECUTION ERROR: ${execution.errorCode ?? "unknown"} - ${execution.output}`
            ].join("\n")
          );

          if (execution.errorCode === "TOOL_NOT_FOUND") {
            repairRetries += 1;
            if (repairRetries > AgentRunner.MAX_TOOL_REPAIR_RETRIES) {
              loopMessages.push({
                role: "user",
                content: "Too many invalid tool names. Continue this step without tools and provide best-effort reasoning."
              });
              break;
            }
          }

          iteration += 1;
          continue;
        }

        repairRetries = 0;
        loopMessages.push({ role: "assistant", content: toolPlan });
        loopMessages.push({
          role: "user",
          content:
            `TOOL RESULTS FOR STEP ${stepIndex + 1}:\n${execution.output}\n\n` +
            `If additional tools are needed for this same step, return strict JSON tool call. ` +
            `If step is complete, output NO_TOOLS_NEEDED.`
        });

        toolTrace.push(
          [
            `STEP ${stepIndex + 1}, ITERATION ${iteration + 1}`,
            "MODEL TOOL PLAN:",
            toolPlan,
            "TOOL RESULTS:",
            execution.output
          ].join("\n")
        );

        iteration += 1;
      }

      if (iteration >= AgentRunner.MAX_TOOL_ITERATIONS) {
        toolTrace.push(`Stopped tool loop at step ${stepIndex + 1} because max iterations was reached.`);
      }
    }

    const finalMessages: OllamaChatMessage[] = [
      ...loopMessages,
      {
        role: "user",
        content:
          "Provide the final user-facing answer in markdown. Do not output tool calls. Include edit JSON block only when user explicitly asks file changes."
      },
      {
        role: "user",
        content: `PLAN USED:\n${executionSteps.map((s, i) => `${i + 1}. ${s}`).join("\n")}`
      },
      {
        role: "user",
        content: `EXECUTION TRACE:\n${executionTrace.join("\n")}`
      },
      ...(toolTrace.length > 0
        ? [
            {
              role: "user" as const,
              content: `TOOL TRACE:\n${toolTrace.join("\n\n")}`
            }
          ]
        : [])
    ];

    // Pass 1: generate candidate answer.
    const draftAnswer = await this.ollama.chat({
      model: opts.model,
      messages: finalMessages,
      temperature: opts.temperature
    });

    // Pass 2 (single extra pass): reflect and improve if needed.
    const reflected = await this.reflectAndImprove({
      model: opts.model,
      temperature: opts.temperature,
      messages: finalMessages,
      draftAnswer
    });

    const final = reflected.improvedAnswer && reflected.improvedAnswer.trim().length > 0 ? reflected.improvedAnswer : draftAnswer;

    // Keep streaming UX by emitting final text in chunks.
    this.streamText(final, onToken);

    this.history.push({
      id: crypto.randomUUID(),
      role: "assistant",
      content: final,
      createdAt: Date.now()
    });

    return final;
  }

  private previousHistoryMessages(): OllamaChatMessage[] {
    return this.history
      .slice(0, -1)
      .slice(-AgentRunner.MAX_HISTORY_MESSAGES)
      .map((message) => ({
        role: message.role,
        content: message.content
      }));
  }

  private currentPrompt(userInput: string, context: string): string {
    return `PROJECT CONTEXT:\n${context}\n\nUSER REQUEST:\n${userInput}`;
  }

  private async buildPlan(
    baseMessages: OllamaChatMessage[],
    model: string,
    temperature: number,
    fallbackInput: string
  ): Promise<{ steps: string[]; rawPlan: string; usedFallback: boolean }> {
    const plannerInstruction =
      `You are a planning module. Produce ONLY valid JSON in this exact schema:\n` +
      `{\n  "plan": ["step 1", "step 2"]\n}\n` +
      `Rules:\n` +
      `- 1 to ${AgentRunner.MAX_PLAN_STEPS} steps\n` +
      `- Each step is short and actionable\n` +
      `- No markdown, no explanation, JSON only`;

    const rawPlan = await this.ollama.chat({
      model,
      messages: [
        ...baseMessages,
        {
          role: "user",
          content: plannerInstruction
        }
      ],
      temperature
    });

    const parsed = this.parsePlan(rawPlan);
    if (parsed.length >= AgentRunner.MIN_PLAN_STEPS) {
      return { steps: parsed, rawPlan, usedFallback: false };
    }

    const fallback = [`Understand and complete the user request: ${fallbackInput}`];
    return { steps: fallback, rawPlan, usedFallback: true };
  }

  private parsePlan(raw: string): string[] {
    const candidates: string[] = [];
    const trimmed = raw.trim();

    candidates.push(trimmed);
    const fenced = trimmed.match(/```json\s*([\s\S]*?)```/i);
    if (fenced?.[1]) {
      candidates.push(fenced[1].trim());
    }

    for (const candidate of candidates) {
      try {
        const obj = JSON.parse(candidate) as PlanJson;
        if (!Array.isArray(obj.plan)) {
          continue;
        }

        const cleaned = obj.plan
          .map((step) => (typeof step === "string" ? step.trim() : ""))
          .filter((step) => step.length > 0)
          .slice(0, AgentRunner.MAX_PLAN_STEPS);

        if (cleaned.length > 0) {
          return cleaned;
        }
      } catch {
        // Try next parse strategy.
      }
    }

    return [];
  }

  private async reflectAndImprove(input: {
    model: string;
    temperature: number;
    messages: OllamaChatMessage[];
    draftAnswer: string;
  }): Promise<{ improvedAnswer?: string }> {
    const reflectionPrompt =
      `You are a strict reviewer for LLM coding answers.\n` +
      `Check the draft answer for:\n` +
      `- code correctness\n` +
      `- whether proposed changes could break the project\n` +
      `- logical errors\n\n` +
      `Return ONLY valid JSON in this schema:\n` +
      `{\n  "hasIssues": true|false,\n  "improvedAnswer": "..."\n}\n` +
      `Rules:\n` +
      `- If no issues found, set hasIssues=false and set improvedAnswer to the original draft unchanged.\n` +
      `- If issues found, set hasIssues=true and return fixed improvedAnswer.\n` +
      `- No markdown fences, JSON only.`;

    const reflectionRaw = await this.ollama.chat({
      model: input.model,
      messages: [
        ...input.messages,
        {
          role: "assistant",
          content: input.draftAnswer
        },
        {
          role: "user",
          content: reflectionPrompt
        }
      ],
      temperature: Math.min(0.3, input.temperature)
    });

    const parsed = this.parseReflection(reflectionRaw);
    if (!parsed) {
      return {};
    }

    if (!parsed.hasIssues) {
      return {};
    }

    const improved = parsed.improvedAnswer.trim();
    if (!improved || improved === input.draftAnswer.trim()) {
      return {};
    }

    return { improvedAnswer: improved };
  }

  private parseReflection(raw: string): { hasIssues: boolean; improvedAnswer: string } | undefined {
    const trimmed = raw.trim();
    const candidates: string[] = [trimmed];
    const fenced = trimmed.match(/```json\s*([\s\S]*?)```/i);
    if (fenced?.[1]) {
      candidates.push(fenced[1].trim());
    }

    for (const candidate of candidates) {
      try {
        const parsed = JSON.parse(candidate) as ReflectionJson;
        if (typeof parsed.hasIssues !== "boolean" || typeof parsed.improvedAnswer !== "string") {
          continue;
        }

        return {
          hasIssues: parsed.hasIssues,
          improvedAnswer: parsed.improvedAnswer
        };
      } catch {
        // Continue trying parsing strategies.
      }
    }

    return undefined;
  }

  private streamText(text: string, onToken: (chunk: string) => void): void {
    const chunkSize = 64;
    for (let i = 0; i < text.length; i += chunkSize) {
      onToken(text.slice(i, i + chunkSize));
    }
  }

  private systemMessage(): OllamaChatMessage {
    return {
      role: "system",
      content: SYSTEM_PROMPT
    };
  }
}

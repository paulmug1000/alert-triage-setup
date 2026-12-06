import Anthropic from "@anthropic-ai/sdk";

export const anthropic = new Anthropic({
  maxRetries: 2,
  timeout: 45000,
});

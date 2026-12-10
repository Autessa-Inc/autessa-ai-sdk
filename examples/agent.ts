// Run: AUTESSA_API_KEY=... ANTHROPIC_API_KEY=... AUTESSA_AGENT_ID=... npx tsx examples/agent.ts
import { randomUUID } from 'node:crypto';
import { anthropic } from '@ai-sdk/anthropic';
import { generateText, stepCountIs } from 'ai';
import { autessaAgentTool } from '@autessa/ai-sdk';

// One id per conversation, made here. In your app, your server makes it and keeps it with the conversation;
// never take it from the browser.
const conversationId = randomUUID();

const support = autessaAgentTool({
  agentId: process.env['AUTESSA_AGENT_ID']!,
  description: 'The order support agent. It can look up orders and explain shipping and refunds.',
  sessionId: conversationId,
});

const { text } = await generateText({
  model: anthropic('claude-opus-5-5'),
  tools: { support },
  stopWhen: stepCountIs(5),
  prompt: 'Ask the support agent where order 1042 is, then tell me in one sentence.',
});
console.log(text);
console.log('Autessa conversation:', await support.conversationId());

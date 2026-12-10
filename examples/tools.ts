// Run: AUTESSA_API_KEY=... ANTHROPIC_API_KEY=... DEMO_USER_ID=... npx tsx examples/tools.ts
import { randomUUID } from 'node:crypto';
import { anthropic } from '@ai-sdk/anthropic';
import { generateText, stepCountIs, wrapLanguageModel } from 'ai';
import { autessaFirewall, autessaTools } from '@autessa/ai-sdk';

// Your own id for the person using the agent. In your app, take it from your sign-in, never from the request.
const userId = process.env['DEMO_USER_ID'] ?? 'demo-user';
// One id per conversation, made here. In your app, your server makes it and keeps it with the conversation;
// never take it from the browser.
const conversationId = randomUUID();

const tools = await autessaTools({ only: ['drive_search', 'drive_read'], sessionId: conversationId });
console.log('Loaded tools:', Object.keys(tools).join(', '));

const { text } = await generateText({
  model: wrapLanguageModel({
    model: anthropic('claude-opus-5-5'),
    middleware: autessaFirewall({ subjectId: userId, sessionId: conversationId }),
  }),
  tools,
  stopWhen: stepCountIs(5),
  prompt: 'Using our Drive, what is our refund policy? Answer in two sentences.',
});
console.log(text);

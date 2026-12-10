// Run: AUTESSA_API_KEY=... ANTHROPIC_API_KEY=... npx tsx examples/evals.ts
import { anthropic } from '@ai-sdk/anthropic';
import { generateText } from 'ai';
import { autessaSynthDataset, gradeGeneration } from '@autessa/ai-sdk';

const system = 'You help customers of a bike shop with their orders. Be brief and never ask for card numbers.';

// Made-up customers and questions, with a column saying what a good answer does.
const { cases } = await autessaSynthDataset({
  description: 'customers asking a bike shop about late or wrong orders, with a column "expected" saying what a good answer does',
  rowCount: 5,
  cases: { user: 'question', expectedOutcome: 'expected', agentInstructions: system },
});

let passed = 0;
for (const c of cases) {
  const result = await generateText({ model: anthropic('claude-opus-5-5'), system, messages: c.messages });
  const grade = await gradeGeneration({
    result,
    system,
    messages: c.messages,
    ...(c.expectedOutcome ? { expectedOutcome: c.expectedOutcome } : {}),
  });
  if (grade.passed) passed++;
  console.log(grade.passed ? 'PASS' : 'FAIL', c.turns[0]?.content);
}
console.log(`${passed}/${cases.length} passed`);

import { describe, expect, it } from 'vitest';
import { generateText, stepCountIs } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { autessaCardTools } from '../src/index';
import { fakeAutessa } from './fakeAutessa';

const CARD = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const REQ = '6ec0bd7f-11c0-43da-975e-2a8ad9ebae0b';
const PAN = '4242424242424242';
const NAMES = [
  'request_purchase',
  'request_subscription',
  'pay_bill',
  'check_payment_request',
  'cancel_payment_request',
  'list_payment_cards',
  'card_balance',
  'list_vendors',
  'propose_vendor',
];
const approved = {
  id: REQ,
  cardId: CARD,
  type: 'PURCHASE',
  status: 'APPROVED',
  merchantName: 'Staples',
  amountCents: 19_500,
  currency: 'usd',
  cardSummary: 'card ready ••••4242, $195 limit, Staples',
};
const opts = { toolCallId: 'x', messages: [], context: {} } as never;

describe('autessaCardTools', () => {
  it('gives the model the nine Agent Cards tools with JSON Schema inputs', () => {
    const tools = autessaCardTools({ client: fakeAutessa().client });
    expect(Object.keys(tools)).toEqual(NAMES);
    const schema = (tools['request_purchase']!.inputSchema as any).jsonSchema;
    expect(schema.required).toEqual(['merchant', 'amountCents', 'reason']);
    expect(Object.keys(autessaCardTools({ client: fakeAutessa().client, only: ['card_balance'] }))).toEqual(['card_balance']);
  });

  it('request_purchase answers with a masked summary, never card details', async () => {
    const api = fakeAutessa({
      routes: {
        '/clients/cards/intents': () => ({ request: approved }),
        '/clients/cards/intents/card': () => ({ number: PAN, cvc: '987', expMonth: 7, expYear: 2029 }),
      },
    });
    const tools = autessaCardTools({ client: api.client, cardId: CARD });
    const out = await tools['request_purchase']!.execute!({ merchant: 'Staples', amountCents: 19_500, reason: 'Paper' }, opts);
    expect(out).toMatch(/^Approved: purchase of \$195\.00 at Staples\. card ready ••••4242/);
    expect(String(out)).not.toContain(PAN);
    expect(api.calls[0]!.path).toBe('/clients/cards/intents');
    expect(api.calls[0]!.body).toEqual({ cardId: CARD, type: 'PURCHASE', merchantName: 'Staples', amountCents: 19_500, reason: 'Paper' });
    expect(api.calls.some((c) => c.path === '/clients/cards/intents/card')).toBe(false);
  });

  it('check_payment_request says to call again while pending; refused input comes back as text', async () => {
    const api = fakeAutessa({
      routes: {
        '/clients/cards/intents/get': () => ({ request: { ...approved, status: 'PENDING_APPROVAL', cardSummary: null } }),
        '/clients/cards/intents/cancel': () => ({ status: 409, body: { errors: ['This request has already been used.'] } }),
      },
    });
    const tools = autessaCardTools({ client: api.client, checkWaitSeconds: 0 });
    expect(await tools['check_payment_request']!.execute!({ requestId: REQ }, opts)).toMatch(/It is still waiting: call check_payment_request again with the same request id/);
    expect(await tools['cancel_payment_request']!.execute!({ requestId: REQ }, opts)).toBe(
      "Couldn't cancel a payment request: This request has already been used.",
    );
  });

  it('runs inside generateText', async () => {
    const api = fakeAutessa({ routes: { '/clients/cards/cards': () => ({ cards: [{ id: CARD, name: 'Supplies', status: 'ACTIVE', mode: 'SINGLE_USE' }] }) } });
    let step = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        step++;
        return step === 1
          ? {
              content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'list_payment_cards', input: '{}' }],
              finishReason: { unified: 'tool-calls', raw: undefined },
              usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
              warnings: [],
            }
          : {
              content: [{ type: 'text', text: 'You have one card.' }],
              finishReason: { unified: 'stop', raw: undefined },
              usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
              warnings: [],
            };
      },
    } as never);
    const result = await generateText({ model, tools: autessaCardTools({ client: api.client }), stopWhen: stepCountIs(3), prompt: 'Which cards can you use?' });
    expect(result.text).toBe('You have one card.');
    const toolResult = result.steps[0]!.toolResults[0] as any;
    expect(String(toolResult.output)).toMatch(/^Cards you may pay with:\n- Supplies \(id 1b9d6bcd/);
  });
});

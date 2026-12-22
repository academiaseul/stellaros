/**
 * The page's Explain button against slow servers. There is no browser here: a few lines of fake
 * DOM (just what client.ts touches) and a fetch whose answers the test releases by hand.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { Account, Asset, Keypair, Memo, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { CIRCLE_USDC, type Fetch } from '@stellaros/lookup';
import { oracleServer, type History } from '../../../packages/lookup/test/price-fakes.js';

class FakeNode {
  hidden = false;
  disabled = false;
  value = '';
  className = '';
  dataset: Record<string, string> = {};
  kids: (FakeNode | string)[] = [];
  listeners: Record<string, ((ev: unknown) => void)[]> = {};
  constructor(
    readonly tag: string,
    private own = '',
  ) {}
  get textContent(): string {
    return this.own + this.kids.map((k) => (typeof k === 'string' ? k : k.textContent)).join('');
  }
  set textContent(v: string) {
    this.kids = [];
    this.own = v;
  }
  append(...k: (FakeNode | string)[]) {
    this.kids.push(...k);
  }
  replaceChildren(...k: (FakeNode | string)[]) {
    this.own = '';
    this.kids = k;
  }
  setAttribute() {}
  removeAttribute() {}
  remove() {}
  querySelector() {
    return null;
  }
  addEventListener(type: string, f: (ev: unknown) => void) {
    (this.listeners[type] ??= []).push(f);
  }
  click() {
    for (const f of this.listeners.click ?? []) f({ preventDefault() {} });
  }
  find(tag: string): FakeNode | undefined {
    for (const k of this.kids) if (typeof k !== 'string') if (k.tag === tag) return k;
    return undefined;
  }
}

const byId = new Map<string, FakeNode>();
const $ = (id: string) => byId.get(id) ?? byId.set(id, new FakeNode('div')).get(id)!;
const ready: (() => void)[] = [];
/** Requests that have not been answered yet, oldest first. */
const waiting: { url: string; answer: (result: unknown) => void }[] = [];
const tick = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};
const answerAll = async (result: unknown) => {
  while (waiting.length) {
    waiting.shift()!.answer(result);
    await tick();
  }
};

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const payment = new TransactionBuilder(new Account(kp(1).publicKey(), '100'), { fee: '100', networkPassphrase: Networks.TESTNET })
  .addOperation(Operation.payment({ destination: kp(2).publicKey(), asset: Asset.native(), amount: '10' }))
  .setTimebounds(0, 1_893_456_000)
  .build()
  .toXDR();
const explainText = async (text: string) => {
  $('input').value = text;
  $('go').click();
  await tick();
};

beforeAll(async () => {
  const g = globalThis as Record<string, unknown>;
  g.Node = FakeNode;
  g.document = {
    getElementById: $,
    createElement: (tag: string) => new FakeNode(tag),
    createTextNode: (t: string) => new FakeNode('#text', t),
    addEventListener: (_type: string, f: () => void) => ready.push(f),
    querySelectorAll: () => [],
  };
  g.fetch = (url: string) => new Promise((resolve) => waiting.push({ url, answer: (result) => resolve({ ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result }) }) }));
  await import('../src/client.js');
  for (const f of ready) f();
  $('network').value = 'testnet';
});

describe('a late answer for an earlier Explain', () => {
  it('does not bring the earlier result back after a failed Explain', async () => {
    await explainText(payment);
    expect($('result').hidden).toBe(false);
    expect($('verdict').textContent).toMatch(/^Fully explained/);
    // Ask for the account checks of that transaction; the two servers are slow.
    $('accounts').find('button')!.click();
    await tick();
    expect(waiting.map((w) => new URL(w.url).host).sort()).toEqual(['soroban-rpc.testnet.stellar.gateway.fm', 'soroban-testnet.stellar.org']);
    // Meanwhile something that cannot be explained is pasted.
    await explainText('this is not a transaction');
    expect($('result').hidden).toBe(true);
    expect($('error').hidden).toBe(false);
    // Now the servers answer for the first transaction: nothing may change.
    await answerAll({ entries: [], latestLedger: 10 });
    expect($('result').hidden).toBe(true);
    expect($('error').hidden).toBe(false);
    expect($('error').textContent).toMatch(/Could not read that transaction/);
  });
  it('an explanation on screen never has an earlier error next to it', async () => {
    await explainText('this is not a transaction');
    expect($('error').hidden).toBe(false);
    await explainText(payment);
    expect($('result').hidden).toBe(false);
    expect($('error').hidden).toBe(true);
  });
});

describe('text written by whoever built the transaction', () => {
  // U+202E reverses the reading order of what follows it; U+200B shows as nothing.
  const RLO = '\u202e';
  const ZW = '\u200b';
  const sly = new TransactionBuilder(new Account(kp(1).publicKey(), '100'), { fee: '100', networkPassphrase: Networks.TESTNET, memo: Memo.text(`pay${RLO}x${ZW}`) })
    .addOperation(Operation.manageData({ name: `k${RLO}y`, value: 'v' }))
    .addOperation(Operation.setOptions({ homeDomain: `a${ZW}b.example` }))
    .setTimebounds(0, 1_893_456_000)
    .build()
    .toXDR();
  const hidden = /[\p{Cf}\p{Zl}\p{Zp}]/u;
  it('is shown with its hidden characters as codes, everywhere on the page', async () => {
    await explainText(sly);
    expect($('result').hidden).toBe(false);
    const env = $('envelope').textContent;
    expect(env).toContain('text: pay\\u{202e}x\\u{200b}');
    const ops = $('ops').textContent;
    expect(ops).toContain('k\\u{202e}y');
    expect(ops).toContain('a\\u{200b}b.example');
    for (const id of ['verdict', 'envelope', 'ops', 'warnings', 'thresholds', 'raw']) expect(hidden.test($(id).textContent), id).toBe(false);
  });
  it('the raw JSON keeps its line breaks and still parses back to the same text', async () => {
    await explainText(sly);
    const raw = $('raw').textContent;
    expect(raw).toContain('\n  ');
    expect(raw).toContain('pay\\u202ex\\u200b');
    const back = JSON.parse(raw) as { envelope: { memo: { value: string } } };
    expect(back.envelope.memo.value).toBe(`pay${RLO}x${ZW}`);
  });
});

describe('the Explain button', () => {
  it('is usable again as soon as a newer Explain starts, and stays so when the old lookup ends', async () => {
    const go = $('go');
    await explainText('ab'.repeat(32)); // a transaction hash: the lookup waits for two servers
    expect(go.disabled).toBe(true);
    expect(go.textContent).toBe('Asking two servers…');
    await explainText(payment); // explained at once, while the lookup is still out
    expect(waiting).toHaveLength(2);
    expect(go.disabled).toBe(false);
    expect(go.textContent).toBe('Explain');
    expect($('result').hidden).toBe(false);
    await answerAll({ status: 'NOT_FOUND' }); // the old lookup ends: it changes nothing
    expect(go.disabled).toBe(false);
    expect(go.textContent).toBe('Explain');
    expect($('result').hidden).toBe(false);
    expect($('error').hidden).toBe(true);
  });
  it('the same when the newer Explain fails at once, and for an account lookup', async () => {
    const go = $('go');
    await explainText(kp(3).publicKey()); // an account ID
    expect(go.disabled).toBe(true);
    await explainText('   ');
    expect(go.disabled).toBe(false);
    expect(go.textContent).toBe('Explain');
    expect($('error').hidden).toBe(false);
    await answerAll({ entries: [], latestLedger: 10 });
    expect(go.disabled).toBe(false);
    expect($('account-result').hidden).toBe(true); // the late account answer is dropped
  });
});

/** Answers the oldest waiting request only. */
const answerNext = async (result: unknown) => {
  waiting.shift()!.answer(result);
  await tick();
};
const count = (text: string, word: string) => text.split(word).length - 1;

describe('the "recorded on testnet a few seconds ago" link', () => {
  const recentHash = 'cd'.repeat(32);
  const listed = { transactions: [{ txHash: recentHash, status: 'SUCCESS', ledger: 990 }] };

  it('fills in the hash it was given and looks it up like a pasted one', async () => {
    await explainText(payment);
    $('recent').click();
    await tick();
    expect(waiting).toHaveLength(1); // one testnet server is asked for a recent hash
    await answerNext({ sequence: 1000 });
    await answerNext(listed);
    expect($('input').value).toBe(recentHash);
    expect($('network').value).toBe('testnet');
    expect(waiting).toHaveLength(2); // the hash is now looked up on two servers
    await answerAll({ status: 'NOT_FOUND' });
    expect($('error').hidden).toBe(false);
  });
  it('is dropped when the visitor does something else before the hash arrives', async () => {
    $('recent').click();
    await tick();
    expect(waiting).toHaveLength(1);
    // Meanwhile the visitor explains something else (an example link does the same: it fills the box and explains).
    await explainText(payment);
    expect($('verdict').textContent).toMatch(/^Fully explained/);
    await answerNext({ sequence: 1000 });
    await answerNext(listed);
    // The late hash changes nothing: not the input box, not the result, and no lookup is started for it.
    expect(waiting).toHaveLength(0);
    expect($('input').value).toBe(payment);
    expect($('result').hidden).toBe(false);
    expect($('error').hidden).toBe(true);
    expect($('verdict').textContent).toMatch(/^Fully explained/);
    expect($('ledger-panel').hidden).toBe(true);
  });
  it('a late failure of that request does not put an error next to the newer result either', async () => {
    $('recent').click();
    await tick();
    await explainText(payment);
    await answerNext({ sequence: 3 }); // no usable ledger number: the request fails
    expect($('error').hidden).toBe(true);
    expect($('result').hidden).toBe(false);
  });
});

describe('the verdict and the two lists it counts', () => {
  it('says how many serious warnings are under the account checks, and the panel says where each list comes from', async () => {
    await explainText(payment);
    $('accounts').find('button')!.click();
    await tick();
    await answerAll({ entries: [], latestLedger: 10 }); // neither the source nor the destination exists
    expect($('verdict').textContent).toBe('2 serious warnings (1 from the account checks): read them before signing.');
    expect(count($('warnings').textContent, 'Danger')).toBe(1); // the Explainer's: the destination does not exist
    expect($('warnings').textContent).toContain('DESTINATION_NOT_FOUND');
    expect(count($('accounts').textContent, 'Danger')).toBe(1); // the account checks': the source does not exist
    expect($('accounts').textContent).toContain("The Explainer's warnings above now use this state; the findings below are from the account checks.");
    expect($('accounts').textContent).not.toContain('include what was found');
    expect($('accounts').textContent).not.toContain("Today's state:");
  });
  it('for a transaction already on the ledger, each account-check finding is labelled as today\'s state', async () => {
    const hash = Buffer.from(TransactionBuilder.fromXDR(payment, Networks.TESTNET).hash()).toString('hex');
    await explainText(hash);
    await answerAll({ status: 'SUCCESS', envelopeXdr: payment, resultXdr: 'AAAAAAAAAGQAAAAAAAAAAQAAAAAAAAABAAAAAAAAAAA=', ledger: 6_247_249, createdAt: '1797259900' });
    expect($('verdict').textContent).toMatch(/^Already on the ledger: it succeeded\. Fully explained/);
    $('accounts').find('button')!.click();
    await tick();
    await answerAll({ entries: [], latestLedger: 10 });
    expect($('verdict').textContent).toBe(
      'Already on the ledger: it succeeded. 2 serious warnings (1 from the account checks). The account checks describe the accounts as they are today, not as they were when it was recorded.',
    );
    expect($('accounts').textContent).toContain("Danger Today's state: Account ");
    expect($('accounts').textContent).toContain('This is the state today, not when the transaction was recorded.');
  });
});

describe('the link while an earlier lookup is still out', () => {
  it('the click is the newer action: the earlier lookup\'s late answer is dropped, and the Explain button is free', async () => {
    const hash = Buffer.from(TransactionBuilder.fromXDR(payment, Networks.TESTNET).hash()).toString('hex');
    await explainText(payment);
    await explainText(hash); // two servers are asked; they are slow
    expect($('go').disabled).toBe(true);
    $('recent').click();
    await tick();
    expect($('go').disabled).toBe(false);
    expect(waiting).toHaveLength(3);
    // The two servers answer the earlier lookup: it must not appear, the link was clicked after it.
    await answerNext({ status: 'SUCCESS', envelopeXdr: payment, resultXdr: 'AAAAAAAAAGQAAAAAAAAAAQAAAAAAAAABAAAAAAAAAAA=', ledger: 6_247_249, createdAt: '1797259900' });
    await answerNext({ status: 'SUCCESS', envelopeXdr: payment, resultXdr: 'AAAAAAAAAGQAAAAAAAAAAQAAAAAAAAABAAAAAAAAAAA=', ledger: 6_247_249, createdAt: '1797259900' });
    expect($('ledger-panel').hidden).toBe(true);
    await answerNext({ sequence: 3 }); // then the link's own request fails
    expect($('error').hidden).toBe(false);
    expect($('error').textContent).toMatch(/returned no ledger number/);
  });
});

describe('"Show US dollar values": two price sources and the exchange-rate check', () => {
  const USDC = new Asset('USDC', CIRCLE_USDC);
  const swap = (destMin: string) =>
    new TransactionBuilder(new Account(kp(1).publicKey(), '100'), { fee: '100', networkPassphrase: Networks.PUBLIC })
      .addOperation(Operation.pathPaymentStrictSend({ sendAsset: USDC, sendAmount: '1000', destination: kp(1).publicKey(), destAsset: Asset.native(), destMin }))
      .setTimebounds(0, 1_893_456_000)
      .build()
      .toXDR();
  /** Explain on mainnet, then click the button with these two servers answering. */
  const show = async (xdr: string, redstone: History | undefined, far = false) => {
    const t = (BigInt(Math.floor(Date.now() / 1000)) - 60n).toString(); // the page uses the real clock
    const reflector: History = { XLM: { [t]: 10n ** 14n / 8n }, USDC: { [t]: 10n ** 14n } };
    const second = redstone ?? { XLM: { [t]: far ? 12_800_000n : 12_490_000n }, USDC: { [t]: 99_990_000n } };
    const s = oracleServer(reflector, { redstone: { history: second } });
    const g = globalThis as Record<string, unknown>;
    const before = g.fetch;
    g.fetch = (url: string, init: Parameters<Fetch>[1]) => s.fetchFn(url, init);
    try {
      $('network').value = 'mainnet';
      await explainText(xdr);
      const asked = s.asked.length;
      const button = $('usd').find('button')!;
      expect(button.textContent).toBe('Show US dollar values');
      expect($('usd').textContent).toContain('from two price oracles, Reflector and RedStone');
      const verdictBefore = $('verdict').textContent;
      button.click();
      await tick();
      return { asked, askedAfter: s.asked.length, verdictBefore };
    } finally {
      g.fetch = before;
      $('network').value = 'testnet';
    }
  };

  it('nothing is asked before the click; a fair rate leaves the verdict as it was', async () => {
    const r = await show(swap('7900'), undefined);
    expect(r.asked).toBe(0);
    expect(r.askedAfter).toBe(12); // two servers × two oracles × (decimals + two assets)
    expect($('verdict').textContent).toBe(r.verdictBefore);
    expect($('verdict').className).toBe('verdict clear');
    const usd = $('usd').textContent;
    expect(usd).toContain('≈ $1,000.00');
    expect(usd).toContain('≈ $987.50');
    expect(usd).toContain('RedStone $0.9999');
    expect(usd).toContain('Exchange rate of operation 1 compared with the oracle rate: within 5% of it.');
    expect($('usd').find('button')).toBeUndefined();
  });
  it('a rate far worse than the market turns the verdict red and is listed in the panel', async () => {
    const r = await show(swap('10'), undefined);
    expect(r.verdictBefore).toMatch(/^Fully explained/);
    expect($('verdict').className).toBe('verdict block');
    expect($('verdict').textContent).toBe('1 serious warning, from the price check: read it before signing.');
    expect($('usd').textContent).toContain('Danger (operation 1) Sends 1000 USDC (about $1,000.00) and accepts as little as 10 XLM (about $1.25) for it');
    expect($('usd').textContent).toContain('PRICE_WORSE_THAN_MARKET');
    expect($('warnings').textContent).toBe('None.'); // the Explainer's own list is unchanged
  });
  it('an offer far below the market is caught too: both of its assets are priced, though only one has an amount', async () => {
    const offer = new TransactionBuilder(new Account(kp(1).publicKey(), '100'), { fee: '100', networkPassphrase: Networks.PUBLIC })
      .addOperation(Operation.manageSellOffer({ selling: Asset.native(), buying: USDC, amount: '1000', price: '0.01' }))
      .setTimebounds(0, 1_893_456_000)
      .build()
      .toXDR();
    const r = await show(offer, undefined);
    expect(r.asked).toBe(0);
    expect(r.askedAfter).toBe(12); // USDC is asked for as well as XLM
    expect(r.verdictBefore).toMatch(/^Fully explained/);
    expect($('verdict').className).toBe('verdict block');
    expect($('usd').textContent).toContain('Danger (operation 1) Offers to sell XLM at 0.01 USDC each');
    expect($('usd').textContent).not.toContain('was not checked');
  });
  it('when the two sources disagree there is no dollar value and the verdict gains a caution', async () => {
    const r = await show(swap('10'), undefined, true);
    expect($('verdict').textContent).not.toBe(r.verdictBefore);
    expect($('verdict').textContent).not.toMatch(/No warnings/);
    expect($('usd').textContent).toContain('PRICE_CHECK_NOT_RUN');
    const usd = $('usd').textContent;
    expect(usd).toContain('No US dollar values: the two price sources disagree on XLM');
    expect(usd).toContain('RedStone $0.1280');
    expect(usd).toContain('The exchange rates were not checked: the two price sources disagree.');
    expect(usd).not.toContain('≈');
  });
  it('when the second source has no price the value says it comes from one source', async () => {
    await show(swap('7900'), {});
    expect($('usd').textContent).toContain('≈ $1,000.00 (one source only)');
    expect($('usd').textContent).toContain('One source only, not cross-checked against a second: RedStone has no price for USDC.');
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import * as R from '../src/brain/rules.js';

test('parses a punctuated menu', () => {
  const o = R.parseMenu('Thank you for calling Riverside Dental. For billing, press 1. For scheduling, press 2. For hours and location, press 3.');
  assert.deepEqual(o.map((x) => x.digit), ['1', '2', '3']);
  assert.equal(R.chooseOption(o, 'move my dental cleaning appointment'), '2');
});

test('parses a menu with no punctuation and spelled-out digits', () => {
  const o = R.parseMenu('thank you for calling riverside dental for billing press one for scheduling press two');
  assert.equal(R.chooseOption(o, 'reschedule my cleaning'), '2');
});

test('parses "press N for X" order', () => {
  const o = R.parseMenu('Press 1 for orders. Press 2 for billing. Press 0 to speak to a representative.');
  assert.equal(R.chooseOption(o, 'where is my order'), '1');
  assert.equal(R.chooseOption(o, 'something unusual'), null);
  assert.equal(R.chooseOption(o, 'something unusual', { allowFallback: true }), '0');
});

test('tells menu, hold and human apart', () => {
  assert.equal(R.classify('For billing, press 1.'), 'menu');
  assert.equal(R.classify('Your call is important to us. Please continue to hold.'), 'hold');
  assert.equal(R.classify('All of our team members are helping other patients. Please stay on the line.'), 'hold');
  assert.equal(R.classify('Thanks for holding, this is Maria with scheduling. How can I help you?'), 'human');
  assert.equal(R.classify('Thank you for calling Riverside Dental.'), 'unknown');
});

test('anything needing the client becomes a bridge, or a callback request if they prefer', () => {
  const rep = "I have Tuesday at 3 PM or Thursday at 9 AM. Which works, and I'll need the patient's date of birth.";
  const a = R.decideHuman({ prefer: 'bridge', name: 'Alex', userNumber: '+19175550142' }, rep);
  assert.equal(a.type, 'bridge');
  assert.ok(a.needs.includes('date of birth'));
  assert.equal(R.decideHuman({ prefer: 'callback' }, rep).type, 'ask_callback');
  assert.equal(R.decideHuman({ prefer: 'bridge' }, 'Can I get the last four of the social?').type, 'bridge');
  assert.equal(R.decideHuman({ prefer: 'bridge' }, 'I will need a card number to hold that.').type, 'bridge');
});

test('filler waits, a plain statement is the answer', () => {
  assert.equal(R.decideHuman({ prefer: 'bridge' }, 'Sure, let me pull that up.').type, 'wait');
  const a = R.decideHuman({ prefer: 'bridge' }, 'That order shipped on Monday and arrives Thursday.');
  assert.equal(a.type, 'done');
  assert.match(a.answer, /shipped on Monday/);
});

test('finds callback times', () => {
  assert.equal(R.whenFrom('I can call them back between 2 and 3 this afternoon.'), 'between 2 and 3 this afternoon');
  assert.equal(R.whenFrom('We will call tomorrow morning'), 'tomorrow morning');
  assert.equal(R.whenFrom('someone will call within the hour'), 'within the hour');
  assert.equal(R.decideAfterCallbackAsk('Sure, around 4 pm today.').type, 'callback');
  assert.equal(R.decideAfterCallbackAsk('Sure, we can do that.').type, 'say');
  assert.deepEqual(R.factsFrom('Cancel my IONOS contracts. My customer number is 314 736 537 and the cancellation number is K-149402620-4.'), { 'customer number': '314736537', 'cancellation request number': 'K-149402620-4' });
  assert.deepEqual(R.factsFrom('the order number is A-1234, thanks'), { 'order number': 'A-1234' });
  assert.deepEqual(R.factsFrom('call Home Depot about my order'), {});
  assert.equal(R.decideHuman({ transfers: 0, botRep: true }, 'Understood. A colleague will take it from here.').type, 'hold');
  assert.ok(R.isRecording("At The Home Depot, we're all about the next generation.", 'The Home Depot'));
  assert.ok(R.isRecording('We\'ll train you. Apply now at careers.homedepot.com.', 'The Home Depot'));
  assert.ok(!R.isRecording('Garden center, this is Mike. How can I help?', 'The Home Depot'));
  assert.ok(!R.isRecording('Oh, $89.', 'The Home Depot'));
  assert.ok(!R.isRecording('Home Depot, how may I help you?', 'The Home Depot'));
  assert.ok(R.prefersCallback('Can you ask Riverside Dental if they have an opening? And call me back with what they say.'));
  assert.equal(R.stripReportWish('find out if they have an opening next Tuesday afternoon, and call them back with the result'), 'find out if they have an opening next Tuesday afternoon');
  // A cashier talking to someone at the register is not asking us for a card.
  assert.deepEqual(R.needsFrom('Just put your credit card on there.'), []);
  assert.deepEqual(R.needsFrom("What's the card you'd like to use?"), ['payment details']);
  // IONOS: the agent's greeting is not a callback time.
  assert.notEqual(R.decideAfterCallbackAsk('Thank you for contacting Ionis. My name is Joe. How can I assist? Is there a question today?').type, 'callback');
  assert.equal(R.decideAfterCallbackAsk('Someone will call him back tomorrow morning.').type, 'callback');
  assert.equal(R.decideHuman({ transfers: 0 }, 'Would you like to be connected to a colleague who can verify you another way and help with this?').type, 'transfer');
});

test('intake helpers', () => {
  const said = "I need to move my Thursday dental cleaning to next week, afternoons. It's under Alex Rivera.";
  assert.equal(R.extractName(said), 'Alex Rivera');
  assert.equal(R.summarizeTask(said), 'move their Thursday dental cleaning to next week, afternoons');
  assert.equal(R.forUser(R.summarizeTask(said)), 'move your Thursday dental cleaning to next week, afternoons');
  assert.equal(R.prefersCallback("Don't ring me, just get a callback after 3"), true);
  assert.equal(R.prefersCallback(said), false);
  assert.equal(R.spokenNumber('+19175550142'), '9 1 7, 5 5 5, 0 1 4 2');
  assert.ok(R.isYes('Yes.') && R.isYes("that's right") && R.isNo('No, wrong'));
});

test('rep name with a capitalized sentence start', () => {
  assert.equal(R.repName('Thanks for holding. This is Maria with Riverside Dental Scheduling.'), 'Maria');
  assert.equal(R.repName('My name is Dana, how can I help?'), 'Dana');
});

test('Domino\'s-style menu: "press 0 at any time" is an option, promos are hold audio', () => {
  const line = 'Press 0 at any time to be connected with a team member to order.';
  assert.equal(R.classify(line), 'menu');
  const o = R.parseMenu(line);
  assert.equal(o[0].digit, '0');
  assert.equal(R.chooseOption(o, 'cancel their order'), '0');
  assert.equal(R.classify('Introducing Domino\'s Parmesan stuffed crust pizza.'), 'hold');
  assert.equal(R.classify('Did you know that Domino\'s offers more than just delicious pizza?'), 'hold');
});

test('store greetings are a person', () => {
  assert.equal(R.classify('Thank you for calling TJ Maxx. May I help you?'), 'human');
  assert.equal(R.classify('TJ Maxx, can I help you?'), 'human');
  assert.equal(R.classify('Thanks for calling TJX. How can I help you?'), 'human');
});

test('backup rules: "call me back" is never a business, and the lead-in is dropped', () => {
  assert.equal(R.extractBusiness('No. Just find out the price and call me back.'), null);
  assert.equal(R.extractBusiness("Can you call Lowe's, find out what their tallest tree is, and how much it costs?").business, "Lowe's");
  assert.equal(R.summarizeTask("Can you call Lowe's, find out what their tallest tree is, and how much it costs?"), 'find out what their tallest tree is, and how much it costs');
});

test('a progress report while they search is a firm wait, not a cue to talk', async () => {
  const { decideHuman } = await import('../src/brain/rules.js');
  const job = { prefer: 'report', summary: 'get the price of the tallest pine tree', name: 'Alex', needs: [] };
  for (const t of ['I found several pine trees.', 'Okay, I see a few options.', 'Let me search for that.']) {
    const d = decideHuman(job, t);
    assert.equal(d.type, 'wait', t);
    assert.equal(d.firm, true, t);
  }
  assert.notEqual(decideHuman(job, 'I found several, the tallest is $89.98.').type, 'wait');
});

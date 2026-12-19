# HoldPilot

**Tell HoldPilot what you need and hang up.** It looks up the business, calls it, works the phone menu, waits on hold, talks to whoever picks up, and calls you back with the answer. If the business needs you personally, it rings you, briefs you, and puts you through.

Built on Twilio ConversationRelay for the Twilio Voice AI Hackathon.

## Try it

Call **+1 (938) 356-2199**.

Calls from the public get the demo. HoldPilot calls a pretend dental office (Riverside Dental) with a real phone menu, real hold time and a scripted receptionist. Say something like:

> "I need to move my Thursday cleaning to next week, afternoons. It's under Jordan."

Then hang up. In a minute or two your phone rings. Press 1 and you're connected to the receptionist, with a short briefing on what has happened so far. If you'd rather not be put through, say *"don't ring me, just get a callback"* and HoldPilot asks the office when they'll call you instead.

Real businesses are only called for the owner's numbers (see *Real businesses* below), so judges and visitors never cause a call to a real store.

## What a real call looks like

On December 12, 2026, HoldPilot made this call (trimmed). It went through a store's phone bot, took a transfer, and got the answer from a person in the garden center:

```
You        Can you call Home Depot in Jersey City and find out the cost of their largest live tree?
HoldPilot  I found The Home Depot at 180 12th St. I'll call them to ask about the cost of their
           largest live tree, and call you back with what they say. Is that right?
You        Yes.
           --- HoldPilot calls the store ---
Store bot  Thank you for calling the Holland Tunnel Home Depot. I'm the store assistant.
HoldPilot  Hi, I'm an AI assistant calling for a customer. What is the cost of your largest live
           tree? The call is transcribed.
Store bot  Fresh cut trees are sold on the store's lot... Would you like me to connect you to the
           garden center to check?
HoldPilot  Yes, please. Thank you.
           --- transfer; HoldPilot waits quietly ---
Garden     Thank you for choosing Home Depot. How may I help you?
HoldPilot  Hi, I'm an AI assistant calling for a customer. What is the cost of your largest live tree?
Garden     1 69.
HoldPilot  Sorry, could you repeat that?
Garden     169.
           --- HoldPilot calls you back ---
HoldPilot  HoldPilot here, about your call to The Home Depot. The garden center said the largest
           live tree costs $169.
```

(Since this call, HoldPilot also asks "and how big is that one?" when a "largest" question gets only a price.)

### Cancelling a subscription (December 16–17, 2026)

The owner had asked IONOS to cancel online three times. Each time IONOS emailed back that the cancellation had to be confirmed by phone, and the billing went on. HoldPilot was asked to call and confirm it. IONOS's line is a voice bot that wants single-word answers, then an AI assistant that verifies the caller with a one-time PIN sent by email. It took several real calls to get right. This is put together from the last two (trimmed, numbers removed):

```
IONOS bot  Please confirm with yes that you consent to the recording.
HoldPilot  Yes.
IONOS bot  Are you already our customer? ... Please tell yes or no.
HoldPilot  Yes.
IONOS AI   Before we start, I just need to confirm it's you. Please tell me your customer number.
HoldPilot  The customer number is 3 1 4 ...            (a detail the owner said it may give)
IONOS AI   3 1 4 ... Is that correct?
HoldPilot  Yes, that is correct.
IONOS AI   A temporary PIN was sent to the email address on the account. Please tell me the PIN.
           --- HoldPilot never reads out PINs or one-time codes; it rings the owner ---
HoldPilot  (to the owner) HoldPilot here, with IONOS on the line... Press 1 or say yes to join.
```

On the final call HoldPilot rang the owner one step early, at the customer number (since fixed: a detail it was given is now always answered by rule). The owner said "yes", gave the number and the PIN from his email, and the agent cancelled all three contracts; IONOS's three cancellation confirmations arrived by email that morning. HoldPilot did the menus, the yes/no prompts and the waiting; the owner did only the verification.

## Three ways a call can end

| You asked | HoldPilot does |
|---|---|
| A question (a price, stock, hours, "do they have…") | Gets the answer and calls you back with it. It never puts you through and never asks the business to call you. If the business needs something only you can give, it ends politely and tells you what they need. |
| Something that needs you (book, change, cancel), or "put me through" | When the person needs you (a choice, your date of birth, a PIN, approval), it rings you, briefs you, and joins you to the call when you press 1 or say yes. |
| "Don't ring me, just get a callback" | Asks the business when they will call you back, and tells you the time. |

## How it uses Twilio

| Piece | Twilio feature |
|---|---|
| Your call to HoldPilot | `<Connect><ConversationRelay>` on the inbound number |
| HoldPilot's call to the business | Calls API with inline TwiML, ConversationRelay on the outbound leg |
| Pressing menu keys | ConversationRelay `sendDigits` |
| Speaking without being cut off | per-message `interruptible: false` on the opening line |
| Leaving ConversationRelay | `end` message with `handoffData`, read at the `<Connect action>` URL |
| Ringing you with a briefing | Calls API, `<Gather>` + `<Say>`; you must press 1, so voicemail is never bridged |
| Joining you and the rep | `<Dial><Conference>` on both legs |
| Calling you with the answer | Calls API, `<Say>` (said twice) |
| The demo office | A second number: `<Gather>` menu, hold messages, then a scripted rep on ConversationRelay |

```
You ──call──▶ HoldPilot number ──▶ /voice/intake ──▶ ws /ws/intake
                                        │  request understood, business looked up, you hang up
                                        ▼
                         Calls API ──▶ business (or demo office)
                              │
                         ws /ws/business     menu → hold → person
                              │                        │
              needs you       │       just the answer  │     callback wanted
                 ▼            │              ▼         │           ▼
     ring you: brief, press 1 │     call you with it   │   ask when they'll call
                 ▼            │                        │
        both legs → Conference│                        │
```

## The parts that were hard

Every item here came from a real test call, and each has a test built from that call's transcript.

- **Speech arrives in pieces.** A store's phone assistant says "I found several pine trees." and then, ten seconds later, the price. HoldPilot collects pieces until the speaker pauses, treats "let me look" or "I found several" as *still working*, and only then replies.
- **Telling a person from a recording.** Promotions, "your call is important", hold music and closed-office messages are all speech. Rules catch the clear cases; Claude classifies the rest.
- **Phone menus.** "Press 0 at any time to speak to an associate" is parsed alongside ordinary menus; spoken menus ("say *pharmacy*") are answered by voice; a menu that loops gets the operator option.
- **Store phone bots.** They talk in bursts with long pauses. With barge-in on, their next burst cut HoldPilot off before a word played, and the bot kept saying "I didn't hear anything." Now HoldPilot's lines to a business are never cut off, and when it hears "I'm the store assistant" it waits out the pauses unless the bot asks something.
- **Transfers.** "Would you like me to connect you to the garden center?" is usually the only way to a real answer, so HoldPilot says yes, waits through "please wait while we transfer your call" without talking to the recording, and introduces itself again, as an AI, to the person who answers.
- **Never filling in for you.** Asked "live or artificial?", HoldPilot says either is fine and repeats what you want; it never adds details you didn't give. Result calls report only what the business said: no guesses, no advice.
- **One voice.** Your call, the business call, and the call back all use the same Google voice (Chirp3-HD), so you hear one assistant.
- **Saying it once.** HoldPilot never repeats a line word for word, introduces itself exactly once, and reads your request back in one short sentence.
- **Voice bots that want one word.** "Say yes if you are already a customer" gets "Yes." and nothing else; a sentence back made IONOS's bot say it couldn't understand. A recorded "Thank you." is not someone picking up.
- **Details you said it may give.** Given a customer number or a reference number, HoldPilot says it digit by digit when asked, confirms it when it's read back ("...Is that correct?"), and never escalates to you for it.
- **Transfers after a callback ask.** If HoldPilot has asked for a callback and the business transfers the call instead, it waits quietly on hold and introduces itself to the new agent. A greeting like "Is there a question today?" is not a callback time.
- **Joining the call.** A keypress alone was missed twice on real calls, so you can press 1 or just say "yes".
- **People hang up on AI callers.** On two calls in December a store associate picked up, heard the opening, and hung up within seconds. HoldPilot still says what it is, but now in one breath ("Hi, quick question from an AI assistant: how much is your largest live tree?"), with "this call is transcribed" on its next line. If someone hangs up right after the opening without a word, it calls back once, a minute later, then reports honestly.
- **Never guessing about money or identity.** See below.

## Safety rules in the code

- Its opening line to every new person says it is an AI assistant, in the same breath as the question. Its next line says the call is transcribed.
- It dials only the demo number, the caller's own number, and, for owner numbers, a number returned by the business lookup or typed by the owner on the HoldPilot machine itself. It never dials a number someone reads out on a call.
- Looked-up numbers must be US numbers; N11 and service codes, 988, premium-rate numbers and HoldPilot's own numbers are refused. Real calls are capped per day.
- A closed office or a voicemail ends the call; HoldPilot never talks to a voicemail.
- Identity details, payments and choices that matter are decided by rules, not the model: they go to you, or end the call with a note of what's needed. Claude handles the rest of the conversation but cannot override those rules.
- It gives only the details the owner listed for that call (such as a customer number). It never says a PIN, password, one-time code or card number; for those it rings the owner.
- Webhooks require a valid Twilio signature. Each job has a random token; WebSocket sessions and webhooks without it are refused.
- Per-caller hourly limit and a hold-time limit.

## Real businesses (owner numbers only)

Callers listed in `OWNER_NUMBERS` can name any business:

1. Claude pulls out the business, town, task and whether you want to be put through or just told the answer.
2. Google Places Text Search finds the business; HoldPilot reads back the name and address, and offers the next match if you say no. Questions about opening hours are answered straight from the lookup, without a call.
3. It calls the number from the lookup and handles the rest as above.

## Run it yourself

```
npm install
npm test                    # 86 tests
npm run simulate            # a full demo call where you join, played in memory
npm run simulate -- miss    # a call where you miss the ring
```

The simulator plays Twilio's part in memory: no calls, texts or keys.

With real numbers:

1. Copy `.env.example` to `.env` and fill it in.
2. In the Twilio Console, set each number's voice webhook (HTTP POST):
   - HoldPilot number: `https://YOUR_HOST/voice/intake`
   - Demo office number: `https://YOUR_HOST/mock/voice`
3. `npm start`, behind any HTTPS tunnel or host Twilio can reach.

`ANTHROPIC_API_KEY` is optional; without it a rule-based brain runs the demo. Real businesses need it, plus `GOOGLE_PLACES_API_KEY`.

**Results by phone:** HoldPilot calls you with the result and says it twice. If you miss that call, it tries twice more, two minutes apart.

**Texts:** US texting needs A2P 10DLC registration for your number. Texts are off by default (`SEND_SMS=0`). Set `SEND_SMS=1` once your number is registered.

## License

MIT © 2026 Banksy AI LLC

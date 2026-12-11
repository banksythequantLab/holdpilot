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

This call took place on December 11, 2026 (lightly trimmed):

```
You        Can you call Home Depot in Secaucus and find out the cost of their tallest pine tree?
HoldPilot  I found The Home Depot at 1055 Paterson Plank Rd. I'll call them to find out the cost
           of their tallest pine tree, and call you back with what they say. Is that right?
You        Yes.
HoldPilot  On it. You can hang up.
           --- HoldPilot calls the store ---
Store      Thank you for calling the Secaucus Home Depot. I'm the store assistant. How can I help?
HoldPilot  Hi, I'm an AI assistant calling for a customer. Could you tell me the price of your
           tallest pine tree? The call is transcribed.
Store      I found several pine trees. ... They're only sold online, for home delivery. The tallest
           option is the 7.5 foot Festive Pine LED artificial Christmas tree for $89.98.
HoldPilot  Thank you, that is everything I needed. Goodbye.
           --- HoldPilot calls you back ---
HoldPilot  HoldPilot here, about your call to The Home Depot. The tallest option is the 7.5 foot
           Festive Pine LED artificial Christmas tree for $89.98, sold online only for home delivery.
```

## Three ways a call can end

| You said | HoldPilot does |
|---|---|
| Nothing special | When a person needs you (a choice, your date of birth, approval), it rings you, briefs you, and joins you to the call when you press 1. |
| "Just get the answer" / "call me back with what they say" | Never puts you through and never asks the business to call you. It gets the answer and calls you with it. If the business needs something only you can give, it ends politely and tells you what they need. |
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

- **Speech arrives in pieces.** A store's phone assistant says "I found several pine trees." and then, ten seconds later, the price. HoldPilot collects pieces until the speaker pauses, treats "let me look" or "I found several" as *still working*, and only then replies.
- **Telling a person from a recording.** Promotions, "your call is important", hold music and closed-office messages are all speech. Rules catch the clear cases; Claude classifies the rest.
- **Phone menus.** "Press 0 at any time to speak to an associate" is parsed alongside ordinary menus; spoken menus ("say *pharmacy*") are answered by voice; a menu that loops gets the operator option.
- **Saying it once.** HoldPilot never repeats a line word for word, introduces itself exactly once, and reads your request back in one short sentence.
- **Never guessing about money or identity.** See below.

## Safety rules in the code

- It says it is an AI assistant in its first sentence to the business, and that the call is transcribed.
- It dials only the demo number, the caller's own number, and, for owner numbers, a number returned by the business lookup. It never dials a number someone reads out.
- Looked-up numbers must be US numbers; N11 and service codes, 988, premium-rate numbers and HoldPilot's own numbers are refused. Real calls are capped per day.
- A closed office or a voicemail ends the call; HoldPilot never talks to a voicemail.
- Identity details, payments and choices that matter are decided by rules, not the model: they go to you, or end the call with a note of what's needed. Claude handles the rest of the conversation but cannot override those rules.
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
npm test                    # 51 tests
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

**Texts:** US texting needs A2P 10DLC registration for your number. Texts are off by default (`SEND_SMS=0`), and results come by phone call. Set `SEND_SMS=1` once your number is registered.

## License

MIT © 2026 Banksy AI LLC

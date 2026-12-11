// Prints a full simulated call. No Twilio account, no keys, no real phone calls.
//   npm run simulate            -> you join the call (live bridge)
//   npm run simulate -- miss    -> you don't pick up (callback ending)
import { runScenario } from '../test/sim.js';

const miss = process.argv.includes('miss');
console.log(`\nHoldPilot simulation: ${miss ? 'you miss the ring, callback is booked' : 'live bridge'}\n`);
await runScenario({ userJoins: !miss, print: console.log });
console.log('');

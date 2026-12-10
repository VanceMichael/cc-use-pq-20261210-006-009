import { command } from '../src/main.js';

const [output, first, last, ...deliveries] = process.argv.slice(2);
await command('joint', [output!, first!, last!, ...deliveries]);
process.stdout.write(JSON.stringify({ peakKB: process.resourceUsage().maxRSS }) + '\n');

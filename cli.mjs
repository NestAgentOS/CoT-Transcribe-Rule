#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { buildJob, estimate, instruction } from './rules.mjs';

const argv = process.argv.slice(2);
const jobs = argv[0] === '--jobs';
if (jobs) argv.shift();
if (argv.length > 1 || argv[0] === '--help' || (argv[0]?.startsWith('-') && argv[0] !== '-')) {
  console.error('Usage: node cli.mjs [--jobs] [turn.json|-]');
  process.exitCode = argv[0] === '--help' ? 0 : 2;
} else {
  try {
    const text = readFileSync(!argv[0] || argv[0] === '-' ? 0 : argv[0], 'utf8');
    let turn;
    try { turn = JSON.parse(text); } catch { throw Error('Invalid JSON'); }
    const tickets = estimate(turn);
    const output = jobs ? tickets.flatMap(ticket => {
      const input = buildJob(turn, ticket);
      return input ? [{ ticket, instruction, input }] : [];
    }) : tickets;
    console.log(JSON.stringify(output, null, 2));
  } catch (error) {
    console.error(error.code || error.message);
    process.exitCode = 1;
  }
}

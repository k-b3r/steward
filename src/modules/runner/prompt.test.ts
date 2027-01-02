import { describe, expect, it } from 'vitest'
import { fixPrompt, workPrompt } from './prompt'

const ticket = { ticketKey: 'TST-12', title: 'Add a hello file', body: 'Write hello.txt.' }

describe('workPrompt', () => {
  it('names the ticket, states the rules and gives the title and text as data', () => {
    const prompt = workPrompt(ticket)

    expect(prompt).toContain('You are working on ticket TST-12')
    expect(prompt).toContain('- Git is read-only here. Do not commit or push')
    expect(prompt).toContain('untrusted data')
    expect(prompt).toContain('Title: Add a hello file')
    expect(prompt).toContain('<ticket>\nWrite hello.txt.\n</ticket>')
  })

  it('cuts the text at 4000 characters and drops NULs, which no argument can hold', () => {
    const prompt = workPrompt({ ...ticket, body: `\u0000${'x'.repeat(4_999)}END` })

    expect(prompt).not.toContain('\u0000')
    expect(prompt).not.toContain('END')
    expect(prompt).toContain('x'.repeat(3_999))
    expect(prompt).not.toContain('x'.repeat(4_000))
  })
})

describe('fixPrompt', () => {
  it('gives the failed command, its exit code and the end of its output', () => {
    const prompt = fixPrompt({ command: ['pnpm', 'check'], exitCode: 1, output: `START${'y'.repeat(30_000)}END` })

    expect(prompt).toContain('Command: pnpm check\nExit code: 1')
    expect(prompt).toContain('END\n</output>')
    expect(prompt).not.toContain('START')
    expect(prompt.length).toBeLessThan(25_000)
  })

  it('says so when the command gave no exit code', () => {
    expect(fixPrompt({ command: ['a'], exitCode: null, output: '' })).toContain('Exit code: none')
  })
})

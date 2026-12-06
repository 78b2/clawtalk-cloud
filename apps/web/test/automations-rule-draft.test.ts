import { describe, expect, it } from 'vitest';
import { EMPTY_RULE_DRAFT, validateRuleDraft, type RuleDraft } from '../src/lib/automations/rule-draft';

const valid = (patch: Partial<RuleDraft> = {}): RuleDraft => ({ ...EMPTY_RULE_DRAFT, name: 'Long calls', title: 'Call back', ...patch });

describe('validateRuleDraft', () => {
  it('builds the request for a valid duration rule that creates a task', () => {
    const res = validateRuleDraft(valid({ seconds: '60' }));
    expect(res).toEqual({
      ok: true,
      request: {
        name: 'Long calls',
        trigger: 'call.hungup',
        condition: { type: 'duration_over', seconds: 60 },
        action: { type: 'create_task', title: 'Call back' },
      },
    });
  });

  it('asks for a name, and refuses one that is only spaces', () => {
    const res = validateRuleDraft(valid({ name: '   ' }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors.name).toBe('Enter a name for the rule.');
  });

  it('refuses a name longer than 120 characters', () => {
    const res = validateRuleDraft(valid({ name: 'a'.repeat(121) }));
    if (res.ok) throw new Error('expected a refusal');
    expect(res.errors.name).toBe('The name must be 120 characters or fewer.');
  });

  it('accepts only whole seconds from 0 to 86400', () => {
    for (const bad of ['', '-1', '1.5', 'abc', '86401']) {
      const res = validateRuleDraft(valid({ seconds: bad }));
      if (res.ok) throw new Error(`expected ${bad} to be refused`);
      expect(res.errors.seconds).toBe('Enter whole seconds from 0 to 86400.');
    }
    expect(validateRuleDraft(valid({ seconds: '0' })).ok).toBe(true);
    expect(validateRuleDraft(valid({ seconds: '86400' })).ok).toBe(true);
  });

  it('asks for a task title when the action creates a task', () => {
    const res = validateRuleDraft(valid({ title: '  ' }));
    if (res.ok) throw new Error('expected a refusal');
    expect(res.errors.title).toBe('Enter a title for the task.');
  });

  it('accepts only an https address for a webhook', () => {
    const base = { actionType: 'send_webhook' as const };
    for (const bad of ['', 'http://crm.example.com/hook', 'ftp://crm.example.com', 'not a url']) {
      const res = validateRuleDraft(valid({ ...base, url: bad }));
      if (res.ok) throw new Error(`expected ${bad} to be refused`);
      expect(res.errors.url).toBe('Use an https:// address, such as https://crm.example.com/hook.');
    }
    const ok = validateRuleDraft(valid({ ...base, seconds: '0', url: ' https://crm.example.com/hook ' }));
    expect(ok).toEqual({
      ok: true,
      request: {
        name: 'Long calls',
        trigger: 'call.hungup',
        condition: { type: 'duration_over', seconds: 0 },
        action: { type: 'send_webhook', url: 'https://crm.example.com/hook' },
      },
    });
  });

  it('uses a duration condition for a voicemail, because a voicemail has no disposition', () => {
    const res = validateRuleDraft(valid({ trigger: 'voicemail.received', conditionType: 'disposition_equals', seconds: '30' }));
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.request.condition).toEqual({ type: 'duration_over', seconds: 30 });
  });

  it('reports every bad field at once, so the form can show them together', () => {
    const res = validateRuleDraft({ ...EMPTY_RULE_DRAFT });
    if (res.ok) throw new Error('expected a refusal');
    expect(Object.keys(res.errors).sort()).toEqual(['name', 'seconds', 'title']);
  });
});

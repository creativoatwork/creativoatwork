import { describe, expect, it } from 'vitest';
import { branchForTask, branchName, projectId, taskId, workerId } from '../src/index.ts';

describe('identifiers', () => {
  it('accepts the documented shape', () => {
    expect(String(projectId('proj-alpha'))).toBe('proj-alpha');
    expect(String(taskId('task_0001'))).toBe('task_0001');
    expect(String(workerId('worker-1'))).toBe('worker-1');
  });

  it.each([
    ['', 'empty'],
    ['Project Alpha', 'whitespace'],
    ['../etc/passwd', 'path traversal'],
    ['proj/alpha', 'path separator'],
    ['ProjAlpha', 'uppercase'],
    ['-leading-dash', 'leading punctuation'],
    ['a'.repeat(64), 'too long'],
  ])('rejects %s (%s)', (raw) => {
    expect(() => projectId(raw)).toThrow(/Invalid projectId/);
  });
});

describe('branch names', () => {
  it('accepts a dam/ branch', () => {
    expect(String(branchName('dam/task_0001'))).toBe('dam/task_0001');
  });

  it.each(['main', 'master', 'production', 'dam/', 'feature/x'])(
    'refuses %s',
    (raw) => {
      expect(() => branchName(raw)).toThrow(/protected branches are not writable/);
    },
  );

  it('does not mistake dam/main for the protected main branch', () => {
    // The protection is the dam/ prefix, which is what a push is authorized against. A task
    // branch that happens to be called "main" is still a task branch.
    expect(String(branchName('dam/main'))).toBe('dam/main');
  });

  it('derives a branch from a task id', () => {
    const id = taskId('task_0001');
    expect(String(branchForTask(id))).toBe('dam/task_0001');
  });
});

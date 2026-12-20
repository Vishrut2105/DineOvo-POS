import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeLogValue, createLogBuffer } from './logBuffer.js';

test('sanitizeLogValue redacts sensitive fields and formats Error objects', () => {
  const input = {
    orderId: 'abc-123',
    password: 'secret-password',
    mobile_no: '9876543210',
    customer_name: 'Rahul',
    err: new Error('Printer offline'),
  };
  const clean = sanitizeLogValue(input);
  assert.equal(clean.orderId, 'abc-123');
  assert.equal(clean.password, '[REDACTED]');
  assert.equal(clean.mobile_no, '[REDACTED]');
  assert.equal(clean.customer_name, '[REDACTED]');
  assert.equal(clean.err.message, 'Printer offline');
  assert.equal(clean.err.name, 'Error');
});

test('createLogBuffer caps breadcrumbs at maxBreadcrumbs and deduplicates rapid repeats', () => {
  const buf = createLogBuffer({ maxBreadcrumbs: 3, dedupWindowMs: 10000 });
  buf.addBreadcrumb('orders', 'one');
  buf.addBreadcrumb('orders', 'two');
  buf.addBreadcrumb('orders', 'three');
  buf.addBreadcrumb('orders', 'four');

  const trail = buf.getBreadcrumbs();
  assert.equal(trail.length, 3);
  assert.deepEqual(trail.map(b => b.message), ['two', 'three', 'four']);

  assert.equal(buf.shouldSendCloud('error', 'print', 'Failed to print', 1000), true);
  assert.equal(buf.shouldSendCloud('error', 'print', 'Failed to print', 2000), false);
  assert.equal(buf.shouldSendCloud('error', 'print', 'Failed to print', 12000), true);
});

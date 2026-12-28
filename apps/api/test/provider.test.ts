import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {providerReference,gatewayReference,provider,providerMode} from '../src/provider';
test('production refuses test keys before constructing the payment provider', () => {
  const original = process.env;
  try {
    process.env = { ...original, NODE_ENV: 'production', MMPAY_PUBLISHABLE_KEY: 'pk_live_mock',
      MMPAY_SECRET_KEY: 'sk_test_mock', MMPAY_APP_ID: 'mock', MMPAY_API_BASE_URL: 'https://mock.invalid',
      PUBLIC_API_URL: 'https://mock.invalid' };
    assert.equal(providerMode(), 'sandbox');
    assert.throws(() => provider(), /requires live/);
    process.env.MMPAY_PUBLISHABLE_KEY = 'pk_test_mock';
    process.env.MMPAY_SECRET_KEY = 'sk_live_mock';
    assert.throws(() => provider(), /requires live/);
  } finally { process.env = original; }
});
test('provider references preserve full UUID identity within the 32-character limit',()=>{
 for(let i=0;i<100;i++){const id=randomUUID(),ref=providerReference(id);assert.match(ref,/^[a-f0-9]{32}$/);assert.equal(gatewayReference(ref),id);assert.equal(gatewayReference(id),id);assert.equal(gatewayReference(ref.toUpperCase()),id);}
 for(const id of ['', 'x'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), '12345678-1234-1234-1234-12345678901x']){assert.throws(()=>gatewayReference(id));assert.throws(()=>providerReference(id));}
});

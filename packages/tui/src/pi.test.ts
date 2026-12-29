import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { registerDadExtension, resolveDadBinary, type PiExtensionAPI } from './pi.ts';

describe('Pi extension shim for native Blood dad binary', () => {
  it('registers /dad, /review, /story, /recap commands and dad_review tool', async () => {
    const commands = new Map<
      string,
      { description: string; handler: (args: string, ctx: any) => Promise<void> | void }
    >();
    const tools: { name: string; execute: (...args: any[]) => Promise<any> }[] = [];
    const api: PiExtensionAPI = {
      registerCommand(name, spec) {
        commands.set(name, spec);
      },
      registerTool(spec) {
        tools.push({ name: spec.name, execute: spec.execute });
      },
    };

    registerDadExtension(api);
    assert.deepEqual([...commands.keys()], ['dad', 'review', 'story', 'recap']);
    assert.equal(tools.length, 1);
    assert.equal(tools[0]?.name, 'dad_review');

    const bin = resolveDadBinary();
    assert.ok(bin.length > 0);

    const notified: string[] = [];
    await commands.get('dad')?.handler('demo', {
      ui: {
        notify(msg: string) {
          notified.push(msg);
        },
      },
    });
    assert.equal(notified.length, 1);
    assert.ok(notified[0]?.includes('## Verified Findings'), 'expected plain review output from blood/dad');

    const toolRes = await tools[0]!.execute('call-1', { target: 'demo', section: 'all' });
    assert.ok(toolRes.content[0].text.includes('workos/authkit-node#412'));
  });
});

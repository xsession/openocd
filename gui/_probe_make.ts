import { makePinConfigProject, pinConfiguratorHome, pinConfiguratorPython, pinConfiguratorCatalog } from './server/pinconfig';
const home = pinConfiguratorHome();
console.log('home:', home, 'python:', pinConfiguratorPython(home));
if (home) {
  const t0 = Date.now();
  try {
    const cat = await pinConfiguratorCatalog(home);
    console.log('catalog entries:', cat.length, `(${Date.now() - t0}ms)`);
    console.log('msp entries:', cat.filter(e => /msp/i.test(e.id + JSON.stringify(e))).map(e => e.id).slice(0, 10));
  } catch (e) { console.log('catalog failed:', (e as Error).message); }
}
process.exit(0);

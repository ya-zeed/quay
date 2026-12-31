// Starts one of the simulators: node main.mjs apple | google | iphone | samsung | windows
const which = process.argv[2];
if (!['apple', 'google', 'iphone', 'samsung', 'windows'].includes(which)) {
  console.error('Say which simulator to start: apple, google, iphone, samsung or windows.');
  process.exit(1);
}
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
await import(`./${which}.mjs`);

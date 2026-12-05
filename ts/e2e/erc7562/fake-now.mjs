// Preload for the bundler process: shift the wall clock to the original block time so that
// paymaster validUntil windows from the Sepolia run are judged as they were at submission time.
const target = Number(process.env.FAKE_NOW_MS);
if (target > 0) {
  const RealDate = Date;
  const off = target - RealDate.now();
  const realNow = RealDate.now.bind(RealDate);
  RealDate.now = () => realNow() + off;
}

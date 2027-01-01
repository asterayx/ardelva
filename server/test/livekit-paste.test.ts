import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLiveKit } from "../web/lib/livekitPaste";

const secret = "Zx9kQ2mV7bN4cL8wR1tY6uP3sD5fG0hJ";
const want = { url: "wss://acme.livekit.cloud", apiKey: "APIabc123XYZ", apiSecret: secret };
test("认得环境变量、带名字的写法和不带名字的三行", () => {
  for (const text of [
    `LIVEKIT_URL=wss://acme.livekit.cloud\nLIVEKIT_API_KEY=APIabc123XYZ\nLIVEKIT_API_SECRET=${secret}`,
    `# LiveKit\nexport LIVEKIT_API_SECRET="${secret}"\r\nexport LIVEKIT_API_KEY='APIabc123XYZ'\r\nexport LIVEKIT_URL="wss://acme.livekit.cloud"\r\n`,
    `URL: wss://acme.livekit.cloud\nAPI Key: APIabc123XYZ\nAPI Secret: ${secret}`,
    `"url": "wss://acme.livekit.cloud",\n"api_key": "APIabc123XYZ",\n"api_secret": "${secret}",`,
    `wss://acme.livekit.cloud\nAPIabc123XYZ\n${secret}`,
    `acme.livekit.cloud APIabc123XYZ ${secret}`,
    `LIVEKIT_URL=acme.livekit.cloud\nLIVEKIT_API_KEY=APIabc123XYZ\nLIVEKIT_API_SECRET=${secret}`,
  ]) assert.deepEqual(parseLiveKit(text), want, text);
});
test("自建服务的 Key、密钥里有等号也认得；缺的留空", () => {
  assert.deepEqual(parseLiveKit("LIVEKIT_URL=ws://10.0.0.5:7880\nLIVEKIT_API_KEY=devkey\nLIVEKIT_API_SECRET=abc=="), { url: "ws://10.0.0.5:7880", apiKey: "devkey", apiSecret: "abc==" });
  assert.deepEqual(parseLiveKit("wss://acme.livekit.cloud"), { url: "wss://acme.livekit.cloud", apiKey: "", apiSecret: "" });
  assert.deepEqual(parseLiveKit(""), { url: "", apiKey: "", apiSecret: "" });
});

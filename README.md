# Quantum Inscriptions

Bitcoin 主网量子铭刻工作台。上传文件或输入文本，在浏览器里生成 SegWit PQSB 金库（默认 80-bit Tags），用 UniSat 或 OKX 钱包支付 Commit，随后广播 Reveal，将铭文直接交付给金库。

## 本地运行

```sh
npm ci
npm run dev -- --host 127.0.0.1
```

使用符合 `package.json` 要求的 Node.js。打开终端显示的网址，点击右上角「连接钱包」，选择 [UniSat](https://unisat.io/download) 或 [OKX](https://web3.okx.com/download)，在扩展中确认 Bitcoin 主网授权。`npm run build` 将静态站点打包到 `dist/`。

付款前请保存 `lock.json` 和订单恢复包，两者包含私密数据。恢复订单时导入订单 JSON；如果文件尚未记录付款交易 ID，可从钱包记录复制。

取回铭文时，打开「金库管理 / 解锁」，选择金库和 UTXO，填写收款地址及矿工费，点击「在浏览器签名」。签名完成后核对到账金额和手续费，再单独确认广播。同一金库只签一次；签名后请下载更新的 `lock.json`，跨设备或浏览器时使用更新版恢复同一笔交易。

浏览器签名使用 WebGPU，支持主网和 Testnet4 的 SegWit Tags（`p2wsh-tags`）和 Pins（`p2wsh-pins`）金库。已有 Pins 金库用原来的 `lock.json` 解锁。主网入库需先确认。桌面浏览器可通过本机回环地址（`127.0.0.1` 或 `localhost`）或 Cloudflare HTTPS 页面访问。局域网测试可用 SSH 将工作台端口转发到访问电脑的回环地址。静态部署只需要上传 `dist/`，签名计算和金库密钥留在访客的浏览器。

## Regtest 验证

需要 Python 3.12+、[Bitcoin Core](https://bitcoincore.org/en/download/)、[ord](https://github.com/ordinals/ord/releases) 和单独安装的 EspressoSystems/PQSB。

Pins 兼容原上游版本 `d021ad902931f606430276268941856df11f1415`，Tags 基于 `3580b122962cca4089b92ae11cbd0ab1791682c5`。测试使用后者，在其 `pqai-btc-everything/implementation-app` 中运行 `solver/build.sh` 和 `(cd verifier && cargo build --release)`。上游实现使用 [MIT 许可](public/PQSB-LICENSE.txt)。

填写本地环境变量：

```sh
cp .env.example .env
# 编辑 .env，填写 PQSB_APP；若 Bitcoin Core 和 ord 已在 PATH，删去 BITCOIN_BIN 和 ORD_BIN。
set -a
source .env
set +a
python3 scripts/regtest/test_inscription.py
```

测试使用独立的 Bitcoin Core regtest 和 ord，检查铭文入库、解锁以及同一聪和内容在转出后保持一致。

浏览器核心逻辑测试：

```sh
node --test scripts/regtest/test_*.mjs
```

浏览器测试需要桌面 Chrome 和 Playwright；可用 `PLAYWRIGHT_MODULE` 指定已安装的 Playwright 模块路径。运行 `node scripts/regtest/browser_solver_fixture.mjs` 对照各档位的 GPU 与 CPU 结果。构建 `dist/` 后，运行 `node scripts/regtest/browser_tags_order.mjs` 验证默认订单和备份恢复，运行 `python3 scripts/regtest/test_browser_inscription.py` 在隔离的 regtest 上验证本站 Tags、上游 Tags 和 Pins 的铭文入库及解锁。

# Quantum Inscriptions

Bitcoin 主网量子铭刻工作台。上传文件或输入文本，在浏览器里生成 SegWit PQSB 金库，用 UniSat 或 OKX 钱包支付 Commit，随后广播 Reveal，将铭文直接交付给金库。

[技术调研与网站方案](docs/pqsb-research.md)

## 本地运行

```sh
npm ci
npm run dev -- --host 127.0.0.1
```

使用符合 `package.json` 要求的 Node.js。打开终端显示的网址，点击右上角「连接钱包」，选择 [UniSat](https://unisat.io/download) 或 [OKX](https://web3.okx.com/download)，在扩展中确认 Bitcoin 主网授权。`npm run build` 将静态站点打包到 `dist/`。

付款前请保存 `lock.json` 和订单恢复包，两者包含私密数据。恢复订单时导入订单 JSON；如果文件尚未记录付款交易 ID，可从钱包记录复制。取回铭文时，用 [EspressoSystems/PQSB](https://github.com/EspressoSystems/PQSB) 官方工具处理 `lock.json`。

## Regtest 验证

需要 Python 3.12+、[Bitcoin Core](https://bitcoincore.org/en/download/)、[ord](https://github.com/ordinals/ord/releases) 和单独安装的 EspressoSystems/PQSB。

PQSB 接口基于提交 `d021ad902931f606430276268941856df11f1415`。按上游说明在其 `pqai-btc-everything/implementation-app` 中运行 `solver/build.sh` 和 `(cd verifier && cargo build --release)`。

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

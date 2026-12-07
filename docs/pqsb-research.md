# PQSB 与量子铭刻网站调研

核验于 2026-12-07（北京时间）。PQSB 源码基于上游提交 [`d021ad9`](https://github.com/EspressoSystems/PQSB/tree/d021ad902931f606430276268941856df11f1415)。

## 可行路径

可以做一个由用户自己保管密钥的 Quantum Inscriptions 网站。单件首版建议走标准 Ordinals 的 Taproot commit/reveal，直接让 reveal 把铭刻 sat 交付至每件作品独立的 SegWit PQSB 金库。另一路可以把已有铭文的 sat 精确转入新金库，原铭刻 ID 不变。内容按 Ordinals 解析和展示，PQSB 管的是所在 UTXO 如何被花掉；日后转入普通钱包，当前锁随之变成该地址使用的普通锁。 [Ordinals 铭刻规范](https://docs.ordinals.com/inscriptions.html) · [Ordinals 转移指南](https://docs.ordinals.com/guides/wallet.html#sending-inscriptions) · [PQSB Builder 文档](https://github.com/EspressoSystems/PQSB/blob/d021ad902931f606430276268941856df11f1415/pqai-btc-everything/implementation-app/docs/pqsb-app.md)

## PQSB 实际改变了什么

- 它用现有 Bitcoin Script 实现基于哈希的一次性签名。花费方为特定交易求解谜题，脚本校验揭示的秘密与谜题是否匹配；改动收款地址、金额等会改变交易摘要。SegWit 实现仍含普通 ECDSA 共签，用于额外的常规防护；P2WSH 在花费前只公开锁脚本的哈希。 [论文](https://github.com/EspressoSystems/PQSB/blob/d021ad902931f606430276268941856df11f1415/Paper/introspection-pqsb.pdf) · [威胁模型](https://github.com/EspressoSystems/PQSB/blob/d021ad902931f606430276268941856df11f1415/pqai-btc-everything/implementation-app/docs/security.md)
- **SegWit PQSB** 使用标准 P2WSH，收款和花费都走普通中继；当前档位为 64、72、80、87、88、95 bits，官方默认 80。上游给出的约 1 秒（RTX 5090）、约 72 秒（M3 GPU）是 80 档花费时的签名参考，生成接收地址时无需做这项搜索。档位描述作者估计的经典伪造工作量；上游明确标为实验且未经审计。 [上游 README](https://github.com/EspressoSystems/PQSB/tree/d021ad902931f606430276268941856df11f1415#practical-quantum-safe-bitcoin) · [档位代码](https://github.com/EspressoSystems/PQSB/blob/d021ad902931f606430276268941856df11f1415/pqai-btc-everything/implementation-app/qsb2/p2wsh_pins.py)
- **Legacy PQSB** 使用约 10 KB 的裸脚本，92–140 bits；入金和花费均属非标准交易，官方实测经矿池直投。网站首版选 SegWit。 [主网实验记录](https://github.com/EspressoSystems/PQSB/blob/d021ad902931f606430276268941856df11f1415/pqai-btc-everything/implementation-app/docs/mainnet.md)
- 一个金库只配一个入账 UTXO，只签出一笔不同的花费。重试发送同一笔 raw transaction；多个独立签名会透露更多秘密。官方签名器保存已签交易，并在主网校验实际 funding 原文、outpoint、金额、锁脚本和共识。备份文件含花费秘密；普通钱包助记词只覆盖钱包资产。 [官方安全约束](https://github.com/EspressoSystems/PQSB/blob/d021ad902931f606430276268941856df11f1415/pqai-btc-everything/implementation-app/docs/security.md) · [签名限制和保存机制](https://github.com/EspressoSystems/PQSB/blob/d021ad902931f606430276268941856df11f1415/pqai-btc-everything/implementation-app/docs/pqsb-app.md#the-steps-segwit-pqsb)

## 对照站与链上观察

- [Ord Dropz 的 Inscribe 工具](https://ord-dropz.xyz/tools/rare-sat) 已有 **Quantum → Quantum Inscriptions**，和 Rare Sats 并列。页面与其[公开前端资源](https://ord-dropz.xyz/_next/static/chunks/155efcf80db873e0.js)显示：钱包连接、文件/元数据、单件或最多 100 件、每件浏览器内生成一个 `p2wsh-pins` 金库、下载单件 JSON 或批量 ZIP、导入金库查看、用官方本地 PQSB 工具解锁。实现禁止一次同时选择 Quantum 与 rare sat 或 parent；普通钱包主要完成付款所需的签名。以上为页面及前端代码观察，未连接钱包、签名或发交易。
- [主网示例的原始交易](https://mempool.space/api/tx/1edc2f5428e87b494fed5fb8e0553369b179c1eab5efaf487d20f914e75b8613) 已在区块 978812 确认。解码见一个 Taproot 输入，tapscript 有 `ord` 信封、`image/jpeg`，无 pointer；唯一输出是 10,000 sats 的 SegWit v0 P2WSH，所以按 Ordinals 的规则，该铭文在 `…8613:0:0`。查询时[该输出尚未花费](https://mempool.space/api/tx/1edc2f5428e87b494fed5fb8e0553369b179c1eab5efaf487d20f914e75b8613/outspend/0)。证据可独立证明主网可把 Ordinals 铭刻直接交付 P2WSH；这笔输出的 witnessScript 暂未公开，无法凭地址独立认定具体 PQSB 档位或实现。Espresso 的[扫描器文档](https://github.com/EspressoSystems/PQSB/blob/d021ad902931f606430276268941856df11f1415/pqai-btc-everything/implementation-app/docs/explorer.md#the-funding-of-a-spend)也明确从花费中识别 SegWit PQSB 的锁脚本，因此只用通用链上数据无法列出全部未花费的金库。

## 首版和验收

1. **单件流程。** 文件上传/预览 → 使用官方本地工具生成的新 PQSB 金库，确认已备份 → 核对文件、金库地址、留存 sats 与两笔交易费 → 支付 PSBT → 等待 commit、reveal → 显示 inscription ID、金库 outpoint、确认状态。标准 `ord` 已支持为每个铭刻指定 `destination`。若首版只接收地址，页面按「P2WSH 地址」显示；展示 PQSB 证明时，可另校验用户提供的公开 witnessScript 与地址、布局的对应关系；始终避免把包含密钥的 JSON 发给后端。 [ord 单件 `--destination` 源码](https://github.com/ordinals/ord/blob/master/src/subcommand/wallet/inscribe.rs#L21) · [ord 批量输出规范](https://docs.ordinals.com/guides/batch-inscribing.html) · [官方金库文件与地址](https://github.com/EspressoSystems/PQSB/blob/d021ad902931f606430276268941856df11f1415/pqai-btc-everything/implementation-app/docs/pqsb-app.md#the-steps-segwit-pqsb)
2. **钱包与取回。** UniSat、Xverse 都有 PSBT 签名接口，可在其支持的测试网接入付款；可把 reveal 的签名交给单用途本地临时密钥。浏览器或服务崩溃后仍要可重试同一 reveal，避免只完成 commit。PQSB 花费第一版走官方本地工具，站点只展示确认的 UTXO、金额、预估费用与取回说明。公开表单禁止收集私钥。 [UniSat Wallet API](https://docs.unisat.io/developer-support/open-api-documentation/unisat-wallet) · [Xverse signPsbt](https://docs.xverse.app/sats-connect/bitcoin-methods/signpsbt) · [官方签名器源码](https://github.com/EspressoSystems/PQSB/blob/d021ad902931f606430276268941856df11f1415/pqai-btc-everything/implementation-app/qsb2/cli.py)
3. **预算和 sat 控制。** 新铭刻的链费由两笔交易的实际 vsize 与选定费率决定。金库留存另算，要留出将来解锁链费和有效输出金额；80 档官方一入一出付款示例约 1,061 vB 到 P2WPKH，到 P2TR/P2WSH 约多 12 vB。建议 reveal 和金库初始铭刻都保持 offset 0。上游单输出签名器直接扣减费用；对后来转入的非零 offset 铭文，必须核对它仍落在收款输出，或另行扩展交易构建。批量或稀有聪到第二阶段，需独立金库及可复现的输入/输出/offset 路由验证。 [官方输出大小说明](https://github.com/EspressoSystems/PQSB/blob/d021ad902931f606430276268941856df11f1415/pqai-btc-everything/implementation-app/docs/pqsb-app.md#the-steps-segwit-pqsb) · [Ordinals 的排序规则](https://docs.ordinals.com/overview.html)
4. **上线闸门。** 先在 Bitcoin Core regtest 跑完「金库生成 → commit/reveal → `ord` 证明铭刻 sat 在目标 UTXO → 从备份恢复并用上游取回 → `ord` 核对同一铭刻 ID 的新位置」。另外检查资金输入未携带铭文或稀有聪、改变找零或手续费不会改变资产预期去向、低留存额被拒、发送中断可安全重试、链重组的状态回退。需要用实际钱包走测试网验收后才开放主网。在上游工作树没有发现许可文件，且 [GitHub API](https://api.github.com/repos/EspressoSystems/PQSB) 的 `license` 为 `null`；公开分发上游代码或其移植前应确认授权，接收用户用官方工具生成的公开地址不需要将实现打包到站点中。

已核验官方协议、源码、参考站公开页面和上述主网交易。另有[本地工作台](../README.md)通过 Bitcoin Core 31.0 和 ord 0.29.1 在隔离 regtest 实测：铭文在高度 102 进入 P2WSH 锁，在高度 103 解锁，聪编号与内容字节保持一致。备份恢复、外部钱包和主网交易留待公开版验证。

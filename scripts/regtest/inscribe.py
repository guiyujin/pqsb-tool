"""Local-only Quantum Inscriptions workbench; every run creates a private regtest."""

import hashlib
import json
import os
import re
import socket
import subprocess
import sys
import time
from contextlib import ExitStack, contextmanager
from decimal import Decimal
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock
from urllib.error import URLError
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[2]
FILES = {'text/plain': 'txt', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp'}
MAX_BYTES = 100_000
POSTAGE = 10_000
SPEND_FEE = 2_200
REGTEST_BUSY = Lock()


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


def validate(data, mime):
    if mime not in FILES or not 0 < len(data) <= MAX_BYTES:
        raise ValueError('请选择 1–100,000 字节的文本、PNG、JPEG 或 WebP。')
    if mime == 'text/plain':
        data.decode('utf-8')


def sats(btc):
    return int(Decimal(str(btc)) * 100_000_000)


def create_vault(work, network, level, pqsb):
    lock = work / 'lock.json'
    generated = command([sys.executable, '-m', 'qsb2', 'p2wsh', 'new', str(lock),
                         '--network', network, '--level', level], cwd=pqsb)
    hrp = {'regtest': 'bcrt', 'test': 'tb'}[network]
    address = re.search(rf'^fund once: ({hrp}1q[a-z0-9]{{58}})$', generated, re.M)
    check(address, 'PQSB 未返回预期的 P2WSH 地址。')
    return lock, address[1]


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def command(args, cwd=None):
    result = subprocess.run(args, cwd=cwd, text=True, capture_output=True, timeout=90)
    if result.returncode:
        detail = (result.stderr or result.stdout).strip()
        raise RuntimeError(f'{Path(args[0]).name} 执行失败：{detail[-400:]}')
    return result.stdout.strip()


@contextmanager
def service(args, log):
    with log.open('wb') as out:
        process = subprocess.Popen(args, stdout=out, stderr=out)
        try:
            yield process
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


def wait_for(process, log, read, ready):
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(log.read_text(errors='replace')[-500:])
        try:
            value = read()
            if ready(value):
                return value
        except (RuntimeError, URLError):
            pass
        time.sleep(0.2)
    raise RuntimeError(f'{log.stem} 等待超时：{log.read_text(errors="replace")[-250:]}')


def run_inscription(data, mime, *, test_unisat_builder=False):
    validate(data, mime)
    pqsb = os.environ.get('PQSB_APP')
    if not pqsb or not (Path(pqsb) / 'qsb2').is_dir():
        raise RuntimeError('请将 PQSB_APP 指向官方 PQSB 的 implementation-app 目录。')
    bitcoin_bin = Path(os.environ['BITCOIN_BIN']) if 'BITCOIN_BIN' in os.environ else None
    bitcoind, cli = [str(bitcoin_bin / bin) if bitcoin_bin else bin for bin in ('bitcoind', 'bitcoin-cli')]
    ord_bin = os.environ.get('ORD_BIN', 'ord')

    with TemporaryDirectory(prefix='pqsb-regtest-') as folder, ExitStack() as stack:
        work = Path(folder)
        core_data = work / 'core'
        core_data.mkdir()
        core_args = ['-regtest', f'-datadir={core_data}', f'-rpcport={free_port()}']
        core_log = work / 'bitcoind.log'
        node = stack.enter_context(service(
            [bitcoind, *core_args, '-listen=0', '-connect=0', '-dnsseed=0', '-txindex=1', '-fallbackfee=0.00002000'],
            core_log,
        ))

        def rpc(method, *args, wallet=False):
            flags = ['-rpcwallet=ord'] if wallet else []
            output = command([cli, *core_args, *flags, method, *args])
            try:
                return json.loads(output, parse_float=Decimal)
            except json.JSONDecodeError:
                return output

        info = wait_for(node, core_log, lambda: rpc('getblockchaininfo'), lambda value: bool(value))
        check(info['chain'] == 'regtest' and info['blocks'] == 0, '需要全新的 regtest 节点。')
        rpc_port = core_args[-1].split('=')[1]
        ord_address = '127.0.0.1'
        ord_port = str(free_port())
        ord_url = f'http://{ord_address}:{ord_port}'
        ord_args = [ord_bin, '--regtest', '--bitcoin-data-dir', str(core_data),
                    '--bitcoin-rpc-url', f'http://127.0.0.1:{rpc_port}', '--data-dir', str(work / 'ord'), '--index-sats']
        ord_log = work / 'ord.log'
        ord_server = stack.enter_context(service(
            [*ord_args, 'server', '--address', ord_address, '--http-port', ord_port, '--polling-interval', '200ms'],
            ord_log,
        ))

        def read(path):
            with urlopen(ord_url + path, timeout=2) as response:
                return response.read()

        def index_height(height):
            wait_for(ord_server, ord_log, lambda: int(read('/r/blockheight')), lambda value: value >= height)

        def wallet(*args):
            return json.loads(command([*ord_args, 'wallet', '--server-url', ord_url, *args]))

        def mine(blocks):
            hashes = rpc('generatetoaddress', str(blocks), mining_address)
            height = rpc('getblockheader', hashes[-1])['height']
            index_height(height)
            return height

        index_height(0)
        wallet('create')
        mining_address = rpc('getnewaddress', '', 'bech32m', wallet=True)
        mine(101)
        pqsb_args = [sys.executable, '-m', 'qsb2', 'p2wsh']
        lock, address = create_vault(work, 'regtest', '64', pqsb)
        content = work / f'inscription.{FILES[mime]}'
        content.write_bytes(data)
        postage = POSTAGE
        if test_unisat_builder:
            fixture = ROOT / 'scripts/regtest/unisat_fixture.mjs'
            backup = str(work / 'unisat-order.json')
            payment = json.loads(command(['node', str(fixture), 'prepare', backup, str(content), mime, address]))
            postage = payment['postage']
            commit_id = rpc('sendtoaddress', payment['address'], str(Decimal(payment['amount']) / 100_000_000), wallet=True)
            mine(1)
            commit = work / 'commit.hex'
            commit.write_text(rpc('getrawtransaction', commit_id))
            signed = json.loads(command(['node', str(fixture), 'reveal', backup, commit_id, str(commit)]))
            acceptance = rpc('testmempoolaccept', json.dumps([signed['hex']]))[0]
            check(acceptance['allowed'], f'UniSat 揭示交易未通过节点策略：{acceptance}')
            check(rpc('sendrawtransaction', signed['hex']) == signed['id'], 'UniSat 揭示交易 ID 不一致。')
            order = {'commit': commit_id, 'reveal': signed['id'], 'inscriptions': [{'id': f"{signed['id']}i0"}],
                     'total_fees': sats(acceptance['fees']['base']) - sats(rpc('gettransaction', commit_id, wallet=True)['fee'])}
        else:
            order = wallet('inscribe', '--file', str(content), '--destination', address,
                           '--postage', f'{postage}sat', '--fee-rate', '2')
        reveal_height = mine(1)
        reveal = rpc('getrawtransaction', order['reveal'], 'true')
        inscription = order['inscriptions'][0]['id']
        before = json.loads(read(f'/r/inscription/{inscription}'))
        prevout = reveal['vout'][0]
        point = f"{order['reveal']}:0"
        check(len(order['inscriptions']) == 1 and inscription == f"{order['reveal']}i0"
              and reveal['vin'][0]['txid'] == order['commit']
              and before['satpoint'] == f'{point}:0'
              and prevout['scriptPubKey']['type'] == 'witness_v0_scripthash'
              and prevout['scriptPubKey']['address'] == address
              and sats(prevout['value']) == postage
              and before['sat'] is not None
              and read(f'/content/{inscription}') == data,
              '铭文内容、satpoint 或入锁交易与订单不一致。')

        destination = rpc('getnewaddress', '', 'bech32m', wallet=True)
        funding = work / 'funding.hex'
        funding.write_text(reveal['hex'])
        spend_file = work / 'lock.spend.hex'
        command([*pqsb_args, 'spend', str(lock), '--outpoint', point, '--amount', str(postage),
                 '--to', destination, '--fee', str(SPEND_FEE), '--funding', str(funding)], cwd=pqsb)
        spend = spend_file.read_text().strip()
        acceptance = rpc('testmempoolaccept', json.dumps([spend]))[0]
        check(acceptance['allowed'], f"解锁交易未通过节点策略：{acceptance.get('reject-reason', '未知原因')}")
        spend_txid = rpc('sendrawtransaction', spend)
        spend_height = mine(1)
        after = json.loads(read(f'/r/inscription/{inscription}'))
        check(after['satpoint'] == f'{spend_txid}:0:0' and after['sat'] == before['sat']
              and after['address'] == destination and after['value'] == postage - SPEND_FEE
              and read(f'/content/{inscription}') == data,
              '解锁后 ord 未确认同一聪和铭文随交易转移。')
        return {
            'inscriptionId': inscription, 'contentHash': hashlib.sha256(data).hexdigest(),
            'commitTxid': order['commit'], 'revealTxid': order['reveal'], 'spendTxid': spend_txid,
            'vaultAddress': address, 'lockedSatpoint': before['satpoint'], 'releasedSatpoint': after['satpoint'],
            'revealHeight': reveal_height, 'spendHeight': spend_height, 'sat': before['sat'],
            'lockedSats': postage, 'releasedSats': after['value'],
            'inscriptionFeesSats': order['total_fees'],
            'spendFeeSats': SPEND_FEE, 'spendVsize': acceptance['vsize'],
        }


class Workbench(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT / 'dist'), **kwargs)

    def reply(self, status, value):
        body = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        host = f'{self.server.server_address[0]}:{self.server.server_port}'
        if self.path not in ('/api/inscribe', '/api/testnet4/vault'):
            self.reply(404, {'error': '接口不存在。'})
            return
        if self.headers.get('Host') != host or self.headers.get('Origin') != f'http://{host}':
            self.reply(403, {'error': '请从工作台所在的地址打开页面。'})
            return
        try:
            if self.path == '/api/testnet4/vault':
                if self.server.server_address[0] != '127.0.0.1':
                    self.reply(403, {'error': '请在本机工作台生成 Testnet4 密钥。'})
                    return
                pqsb = os.environ.get('PQSB_APP')
                check(pqsb, '请先设置 PQSB_APP。')
                with TemporaryDirectory(prefix='pqsb-testnet4-') as folder:
                    lock, address = create_vault(Path(folder), 'test', '80', pqsb)
                    self.reply(200, {'address': address, 'vault': json.loads(lock.read_text())})
                return
            size = int(self.headers.get('Content-Length', 0))
            if not 0 < size <= MAX_BYTES:
                raise ValueError('内容应为 1–100,000 字节。')
            payload = self.rfile.read(size)
            if not REGTEST_BUSY.acquire(blocking=False):
                self.reply(429, {'error': '另一笔本地测试正在处理，请稍后重试。'})
                return
            try:
                result = run_inscription(payload, self.headers.get_content_type())
            finally:
                REGTEST_BUSY.release()
        except ValueError as error:
            self.reply(400, {'error': str(error)})
        except (RuntimeError, OSError, subprocess.TimeoutExpired) as error:
            self.reply(503, {'error': str(error)})
        else:
            self.reply(200, result)


if __name__ == '__main__':
    if not (ROOT / 'dist' / 'index.html').is_file():
        sys.exit('请先运行 npm run build。')
    host = os.environ.get('PQSB_HOST', '127.0.0.1')
    with ThreadingHTTPServer((host, int(os.environ.get('PQSB_PORT', '8787'))), Workbench) as server:
        print(f'http://{host}:{server.server_port}', flush=True)
        server.serve_forever()

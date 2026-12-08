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
from threading import Lock, Thread
from urllib.error import URLError
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[2]
FILES = {'text/plain': 'txt', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp'}
MAX_BYTES = 100_000
POSTAGE = 10_000
SPEND_FEE = 2_200
REGTEST_BUSY = Lock()
LOCAL_UNLOCK_LOCK = Lock()
LOCAL_UNLOCK_RUNNING = set()
LOCAL_UNLOCK_ERRORS = {}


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


def command(args, cwd=None, *, timeout=90):
    result = subprocess.run(args, cwd=cwd, text=True, capture_output=True, timeout=timeout)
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


def run_inscription(data, mime, *, test_unisat_builder=False, browser_vault=None):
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
        wallet_fixture = ROOT / 'scripts/regtest/unisat_fixture.mjs'
        if browser_vault in ('pins', 'tags'):
            lock = work / 'lock.json'
            address = command(['node', str(wallet_fixture), 'vault', str(lock), browser_vault])
        else:
            lock, address = create_vault(work, 'regtest', '64', pqsb)
        vault = json.loads(lock.read_text())
        content = work / f'inscription.{FILES[mime]}'
        content.write_bytes(data)
        postage = 20_000 if browser_vault else POSTAGE
        if test_unisat_builder:
            backup = str(work / 'unisat-order.json')
            extra_postage = [str(postage)] if browser_vault else []
            payment = json.loads(command(['node', str(wallet_fixture), 'prepare', backup, str(content), mime, address, *extra_postage]))
            postage = payment['postage']
            commit_id = rpc('sendtoaddress', payment['address'], str(Decimal(payment['amount']) / 100_000_000), wallet=True)
            mine(1)
            commit = work / 'commit.hex'
            commit.write_text(rpc('getrawtransaction', commit_id))
            signed = json.loads(command(['node', str(wallet_fixture), 'reveal', backup, commit_id, str(commit)]))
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
        if browser_vault:
            fixture = work / 'browser-fixture.json'
            fixture.write_text(json.dumps({
                'vault': vault, 'funding': reveal['hex'], 'recipient': destination,
                'utxo': {'txid': reveal['txid'], 'vout': 0, 'value': postage, 'status': {'confirmed': True}},
                'feeRate': 11,
            }))
            signed = json.loads(command(['node', str(ROOT / 'scripts/regtest/browser_solver_fixture.mjs'), str(fixture)], timeout=900))
            spend, spend_fee = signed['hex'], signed['fee']
        else:
            spend_file = work / 'lock.spend.hex'
            spend_fee = SPEND_FEE
            command([*pqsb_args, 'spend', str(lock), '--outpoint', point, '--amount', str(postage),
                     '--to', destination, '--fee', str(SPEND_FEE), '--funding', str(funding)], cwd=pqsb)
            spend = spend_file.read_text().strip()
        acceptance = rpc('testmempoolaccept', json.dumps([spend]))[0]
        check(acceptance['allowed'], f"解锁交易未通过节点策略：{acceptance.get('reject-reason', '未知原因')}")
        spend_txid = rpc('sendrawtransaction', spend)
        spend_height = mine(1)
        after = json.loads(read(f'/r/inscription/{inscription}'))
        check(after['satpoint'] == f'{spend_txid}:0:0' and after['sat'] == before['sat']
              and after['address'] == destination and after['value'] == postage - spend_fee
              and read(f'/content/{inscription}') == data,
              '解锁后 ord 未确认同一聪和铭文随交易转移。')
        return {
            'inscriptionId': inscription, 'contentHash': hashlib.sha256(data).hexdigest(), 'lockType': vault['lock'],
            'commitTxid': order['commit'], 'revealTxid': order['reveal'], 'spendTxid': spend_txid,
            'vaultAddress': address, 'lockedSatpoint': before['satpoint'], 'releasedSatpoint': after['satpoint'],
            'revealHeight': reveal_height, 'spendHeight': spend_height, 'sat': before['sat'],
            'lockedSats': postage, 'releasedSats': after['value'],
            'inscriptionFeesSats': order['total_fees'],
            'spendFeeSats': spend_fee, 'spendVsize': acceptance['vsize'],
        }


def local_unlock_app():
    configured = os.environ.get('PQSB_APP')
    if not configured:
        return None
    root = Path(configured).resolve()
    suffix = '.exe' if os.name == 'nt' else ''
    verifier = root / 'verifier' / 'target' / 'release' / f'qsb_verify{suffix}'
    names = ('search_metal', 'search', 'search_armsha_cpu', 'search_shani_cpu', 'search_cpu')
    if (root / 'qsb2' / '__main__.py').is_file() and os.access(verifier, os.X_OK) and any(
        os.access(root / 'solver' / (name + suffix), os.X_OK) for name in names
    ):
        return root
    return None


def local_unlock_path(lock_id):
    if not isinstance(lock_id, str) or not re.fullmatch(r'[a-f0-9]{64}', lock_id):
        raise ValueError('金库标识无效。')
    root = Path(os.environ.get('PQSB_UNLOCK_DIR', Path.home() / '.local/share/pqsb-tool/unlocks'))
    return root / lock_id / 'LOCK.json'


def local_unlock_status(lock_id):
    path = local_unlock_path(lock_id)
    try:
        record = json.loads(path.read_text())
    except FileNotFoundError:
        record = {}
    if record.get('spent_by'):
        if not record.get('spend_hex'):
            return {'state': 'failed', 'error': '本机记录已有签名标记，请导入原签名交易恢复。'}
        return {'state': 'signed', 'txid': record['spent_by'], 'hex': record['spend_hex']}
    with LOCAL_UNLOCK_LOCK:
        if lock_id in LOCAL_UNLOCK_RUNNING:
            return {'state': 'working'}
        if lock_id in LOCAL_UNLOCK_ERRORS:
            return {'state': 'failed', 'error': LOCAL_UNLOCK_ERRORS[lock_id]}
    return {'state': 'idle'}


def local_unlock_worker(lock_id, path, args, funding, pqsb):
    error = None
    try:
        with TemporaryDirectory(dir=path.parent) as directory:
            fund = Path(directory) / 'funding.hex'
            fund.write_text(funding)
            result = subprocess.run([sys.executable, '-m', 'qsb2', 'p2wsh', 'spend', str(path),
                                     '--funding', str(fund), *args], cwd=pqsb,
                                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if result.returncode:
                error = '本机求解器未生成交易。请检查入库交易、费率与官方工具配置。'
    except OSError:
        error = '本机求解器启动失败。'
    finally:
        with LOCAL_UNLOCK_LOCK:
            LOCAL_UNLOCK_RUNNING.discard(lock_id)
            if error:
                LOCAL_UNLOCK_ERRORS[lock_id] = error


def local_unlock_request(payload, pqsb):
    if not isinstance(payload, dict):
        raise ValueError('解锁参数无效。')
    vault = payload.get('vault')
    if not isinstance(vault, dict) or vault.get('lock') not in ('p2wsh-pins', 'p2wsh-tags') or vault.get('network') not in ('main', 'test'):
        raise ValueError('请选择主网或 Testnet4 的 PQSB 金库。')
    if vault.get('spent_by') or vault.get('spend_hex'):
        raise ValueError('该金库已签过，请恢复同一笔交易。')
    outpoint, recipient, funding = (payload.get(key) for key in ('outpoint', 'recipient', 'funding'))
    amount, fee, low_fee = (payload.get(key) for key in ('amount', 'fee', 'lowFee'))
    hrp = 'bc' if vault['network'] == 'main' else 'tb'
    if (not isinstance(outpoint, str) or not re.fullmatch(r'[a-f0-9]{64}:[0-9]{1,6}', outpoint)
        or not isinstance(recipient, str) or not re.fullmatch(rf'{hrp}1[qp][023456789acdefghjklmnpqrstuvwxyz]{{38,58}}', recipient)
        or not isinstance(funding, str) or not re.fullmatch(r'(?:[0-9a-fA-F]{2})+', funding)
        or type(amount) is not int or type(fee) is not int or amount > 2_100_000_000_000_000 or not 0 < fee <= amount - 546
        or type(low_fee) is not bool):
        raise ValueError('解锁参数无效，请核对收款地址、金额和入库交易。')
    script = vault.get('script')
    if not isinstance(script, str) or not re.fullmatch(r'(?:[a-f0-9]{2}){1,10000}', script):
        raise ValueError('金库脚本无效。')
    lock_id = hashlib.sha256(bytes.fromhex(script)).hexdigest()
    path = local_unlock_path(lock_id)
    previous = local_unlock_status(lock_id)
    if previous['state'] in ('signed', 'working'):
        return previous
    if previous['state'] == 'failed' and path.exists() and json.loads(path.read_text()).get('spent_by'):
        return previous
    with LOCAL_UNLOCK_LOCK:
        if lock_id in LOCAL_UNLOCK_RUNNING:
            return {'state': 'working'}
        if LOCAL_UNLOCK_RUNNING:
            raise ValueError('本机正在求解另一笔金库，完成后再试。')
        path.parent.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        path.parent.mkdir(mode=0o700, exist_ok=True)
        if not path.exists():
            # Install a complete private file atomically, without replacing an existing vault.
            with TemporaryDirectory(dir=path.parent) as directory:
                draft = Path(directory) / 'lock.json'
                with os.fdopen(os.open(draft, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as file:
                    json.dump(vault, file)
                    file.flush()
                    os.fsync(file.fileno())
                try:
                    os.link(draft, path)
                except FileExistsError:
                    pass
        existing = json.loads(path.read_text())
        if existing.get('network') != vault['network'] or existing.get('script') != script:
            raise ValueError('本机已有同一金库脚本的记录，请检查网络和备份。')
        args = ['--outpoint', outpoint, '--amount', str(amount), '--to', recipient, '--fee', str(fee)]
        if low_fee:
            args.append('--low-fee')
        worker = Thread(target=local_unlock_worker, args=(lock_id, path, args, funding, pqsb), daemon=True)
        LOCAL_UNLOCK_ERRORS.pop(lock_id, None)
        LOCAL_UNLOCK_RUNNING.add(lock_id)
        worker.start()
    return {'state': 'working'}


class Workbench(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT / 'dist'), **kwargs)

    def reply(self, status, value):
        body = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path != '/api/vault/unlock':
            super().do_GET()
            return
        host = f'127.0.0.1:{self.server.server_port}'
        available = self.server.server_address[0] == '127.0.0.1' and self.headers.get('Host') == host
        self.reply(200, {'available': bool(available and local_unlock_app())})

    def do_POST(self):
        host = f'{self.server.server_address[0]}:{self.server.server_port}'
        if self.path not in ('/api/inscribe', '/api/testnet4/vault', '/api/vault/unlock', '/api/vault/unlock/status'):
            self.reply(404, {'error': '接口不存在。'})
            return
        if self.headers.get('Host') != host or self.headers.get('Origin') != f'http://{host}':
            self.reply(403, {'error': '请从工作台所在的地址打开页面。'})
            return
        try:
            if self.path.startswith('/api/vault/unlock'):
                if self.server.server_address[0] != '127.0.0.1':
                    self.reply(403, {'error': '本机解锁只在 127.0.0.1 开放。'})
                    return
                if self.headers.get_content_type() != 'application/json':
                    raise ValueError('请从金库解锁页面提交。')
                size = int(self.headers.get('Content-Length', 0))
                if not 0 < size <= 1_000_000:
                    raise ValueError('解锁参数大小无效。')
                payload = json.loads(self.rfile.read(size))
                if self.path.endswith('/status'):
                    result = local_unlock_status(payload.get('lockId') if isinstance(payload, dict) else None)
                else:
                    pqsb = local_unlock_app()
                    check(pqsb, '请先为本机工作台配置官方求解器与共识验证器。')
                    result = local_unlock_request(payload, pqsb)
                self.reply(200, result)
                return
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

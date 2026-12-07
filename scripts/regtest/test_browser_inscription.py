"""An unsigned 80-bit vault goes through Chrome WebGPU, Core and ord on regtest."""

import hashlib
import unittest

from inscribe import run_inscription


class BrowserInscriptionFlow(unittest.TestCase):
    def test_browser_solves_and_preserves_inscription(self):
        payload = '浏览器 PQSB 解锁测试\n'.encode()
        result = run_inscription(payload, 'text/plain', test_browser_solver=True)
        self.assertEqual(result['contentHash'], hashlib.sha256(payload).hexdigest())
        self.assertEqual(result['releasedSatpoint'], f"{result['spendTxid']}:0:0")
        self.assertEqual(result['releasedSats'], result['lockedSats'] - result['spendFeeSats'])
        self.assertEqual(result['spendHeight'], result['revealHeight'] + 1)
        rate = result['spendFeeSats'] / result['spendVsize']
        self.assertGreaterEqual(rate, 11)
        self.assertLess(rate, 11.02)


if __name__ == '__main__':
    unittest.main()

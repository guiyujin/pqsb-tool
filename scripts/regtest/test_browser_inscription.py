"""Unsigned Pins and Tags vaults go through Chrome WebGPU, Core and ord on regtest."""

import hashlib
import unittest

from inscribe import run_inscription


class BrowserInscriptionFlow(unittest.TestCase):
    def check_inscription(self, result, payload, lock_type):
        self.assertEqual(result['lockType'], lock_type)
        self.assertEqual(result['contentHash'], hashlib.sha256(payload).hexdigest())
        self.assertEqual(result['lockedSatpoint'], f"{result['revealTxid']}:0:0")
        self.assertEqual(result['releasedSatpoint'], f"{result['spendTxid']}:0:0")
        self.assertEqual(result['releasedSats'], result['lockedSats'] - result['spendFeeSats'])
        self.assertEqual(result['spendHeight'], result['revealHeight'] + 1)
        rate = result['spendFeeSats'] / result['spendVsize']
        self.assertGreaterEqual(rate, 11)
        self.assertLess(rate, 11.2)

    def test_browser_solves_pins_and_preserves_inscription(self):
        payload = '浏览器 PQSB Pins 解锁测试\n'.encode()
        self.check_inscription(run_inscription(payload, 'text/plain', browser_vault='pins'), payload, 'p2wsh-pins')

    def test_browser_solves_site_tags_after_site_commit_and_reveal(self):
        payload = '本站 PQSB Tags 铭文取回测试\n'.encode()
        result = run_inscription(payload, 'text/plain', test_unisat_builder=True, browser_vault='tags')
        self.check_inscription(result, payload, 'p2wsh-tags')

    def test_browser_imports_and_solves_upstream_tags(self):
        payload = '上游 PQSB Tags 导入解锁测试\n'.encode()
        result = run_inscription(payload, 'text/plain', browser_vault='upstream-tags')
        self.check_inscription(result, payload, 'p2wsh-tags')


if __name__ == '__main__':
    unittest.main()

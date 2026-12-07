"""End-to-end contract: real Core, ord and upstream PQSB on an isolated regtest."""

import hashlib
import unittest

from inscribe import run_inscription


class InscriptionFlow(unittest.TestCase):
    def test_unisat_builder_on_regtest(self):
        payload = b'UniSat-style funded commit / recovered reveal'
        result = run_inscription(payload, 'text/plain', test_unisat_builder=True)
        self.assertEqual(result['lockedSats'], 5_000)
        self.assertEqual(result['contentHash'], hashlib.sha256(payload).hexdigest())
        self.assertEqual(result['revealHeight'], 103)
        self.assertEqual(result['releasedSatpoint'], f"{result['spendTxid']}:0:0")

    def test_content_and_sat_survive_vault_spend(self):
        payload = 'PQSB 测试铭文\n'.encode()
        result = run_inscription(payload, 'text/plain')
        self.assertEqual(result['contentHash'], hashlib.sha256(payload).hexdigest())
        self.assertTrue(result['vaultAddress'].startswith('bcrt1q'))
        self.assertEqual(result['inscriptionId'], f"{result['revealTxid']}i0")
        self.assertEqual(result['lockedSatpoint'], f"{result['revealTxid']}:0:0")
        self.assertEqual(result['releasedSatpoint'], f"{result['spendTxid']}:0:0")
        self.assertNotEqual(result['commitTxid'], result['revealTxid'])
        self.assertEqual(result['lockedSats'] - result['spendFeeSats'], result['releasedSats'])
        self.assertGreater(result['spendHeight'], result['revealHeight'])
        self.assertGreaterEqual(result['spendFeeSats'], result['spendVsize'])


if __name__ == '__main__':
    unittest.main()

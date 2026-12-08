import hashlib
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from inscribe import local_unlock_request, local_unlock_status


class LocalUnlockTest(unittest.TestCase):
    def setUp(self):
        self.folder = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {'PQSB_UNLOCK_DIR': self.folder}))
        self.script = '51'
        self.lock_id = hashlib.sha256(bytes.fromhex(self.script)).hexdigest()
        self.vault = {'lock': 'p2wsh-pins', 'network': 'test', 'script': self.script,
                      'key': '01' * 32, 'scalars': ['02' * 32], 'pins': 0, 'limits': [59], 'spent_by': None}
        self.request = {'vault': self.vault, 'outpoint': '03' * 32 + ':0', 'amount': 5000,
                        'fee': 2200, 'recipient': 'tb1q' + 'q' * 38, 'funding': '00', 'lowFee': False}

    def test_requests_cannot_choose_a_file_or_sign_with_an_existing_marker(self):
        with self.assertRaises(ValueError):
            local_unlock_status('../bogus')
        with self.assertRaises(ValueError):
            local_unlock_request({**self.request, 'fee': 4900}, Path(self.folder))
        with self.assertRaises(ValueError):
            local_unlock_request({**self.request, 'recipient': 'tb1q hello'}, Path(self.folder))
        with self.assertRaises(ValueError):
            local_unlock_request({**self.request, 'vault': {**self.vault, 'spent_by': '04' * 32}}, Path(self.folder))

    def test_tags_vault_is_accepted_by_local_unlock(self):
        tags_vault = {'lock': 'p2wsh-tags', 'network': 'test', 'script': self.script,
                      'key': '01' * 32, 'scalars': ['02' * 32], 'schedule': 'AlBllCllllf', 'joins': '224', 'cap': 2,
                      'limits': [59], 'spent_by': None}
        with patch('inscribe.Thread') as thread:
            response = local_unlock_request({**self.request, 'vault': tags_vault}, Path(self.folder))
            thread.assert_called_once()
        self.assertEqual(response, {'state': 'working'})

    def test_existing_signed_file_is_reused_without_starting_another_signer(self):
        work = Path(self.folder) / self.lock_id
        work.mkdir()
        (work / 'LOCK.json').write_text(json.dumps({**self.vault, 'spent_by': '04' * 32, 'spend_hex': 'abcd'}))
        with patch('inscribe.Thread') as thread:
            response = local_unlock_request(self.request, Path(self.folder))
            thread.assert_not_called()
        self.assertEqual(response, {'state': 'signed', 'txid': '04' * 32, 'hex': 'abcd'})
        self.assertEqual(local_unlock_status(self.lock_id), response)


if __name__ == '__main__':
    unittest.main()

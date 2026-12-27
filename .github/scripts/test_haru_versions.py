import unittest

from dsh_versions import select_versions


class DshVersionsTests(unittest.TestCase):
    def test_publication_order_includes_prereleases_and_ignores_tags(self):
        self.assertEqual(select_versions({
            "created": "2020-01-01T00:00:00Z", "modified": "2030-01-01T00:00:00Z",
            "1.0.0": "2026-01-03T00:00:00Z",
            "2.0.0-rc.1": "2026-01-02T00:00:00Z",
            "1.0.1-alpha.1": "2026-01-04T00:00:00Z",
        }), ["1.0.1-alpha.1", "1.0.0"])

    def test_missing_invalid_or_ambiguous_versions_fail_closed(self):
        for data in ([], {}, {"1.0.0": "2026-01-01T00:00:00Z"},
                     {"latest": "2026-01-01T00:00:00Z"},
                     {"1.0.0": "not a date"},
                     {"1.0.0": "2026-01-01T00:00:00"},
                     {"1.0.0": "2026-01-01T00:00:00Z", "1.0.1": "2026-01-01T00:00:00Z"}):
            with self.subTest(data=data), self.assertRaises(ValueError):
                select_versions(data)

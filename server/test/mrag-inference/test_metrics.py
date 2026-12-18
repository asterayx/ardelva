import importlib.util
import pathlib
import unittest

spec = importlib.util.spec_from_file_location('metrics', pathlib.Path(__file__).with_name('collect-metrics.py'))
metrics = importlib.util.module_from_spec(spec)
spec.loader.exec_module(metrics)


class MetricsTest(unittest.TestCase):
    def test_whitelist_and_missing_data(self):
        text = '''# HELP ignored
vllm:request_queue_time_seconds_count{model_name="private"} 2
vllm:request_queue_time_seconds_sum{model_name="private"} 0.1
secret_metric{tenant="private"} 99
vllm:num_requests_waiting 0
'''
        result = metrics.summary(text)
        self.assertEqual(result['timings']['request_queue_time_seconds']['meanMs'], 50)
        self.assertIsNone(result['timings']['request_inference_time_seconds']['meanMs'])
        self.assertNotIn('private', str(result))
        self.assertNotIn('secret_metric', result)

    def test_aggregate_labels_and_reject_nonfinite(self):
        values = metrics.parse('x{a="a"} 2\nx{a="b"} 3\ny NaN\nz +Inf\n')
        self.assertEqual(values, {'x': 5})


if __name__ == '__main__':
    unittest.main()

import pytest


def test_published_package_uses_its_own_handler_and_excludes_deployment_modules(tmp_path):
    from awair.lmbda.deploy import copy_lambda_handler

    installed = tmp_path / 'awair/lmbda'
    installed.mkdir(parents=True)
    (installed / 'updater.py').write_text('# published handler\n')
    (installed / 'deploy.py').write_text('# deployment-only module\n')
    copy_lambda_handler(tmp_path, 'pypi')
    assert (tmp_path / 'lambda_function.py').read_text() == '# published handler\n'
    assert sorted(p.name for p in (tmp_path / 'awair').iterdir()) == []


def test_source_package_uses_current_handler(tmp_path):
    from pathlib import Path

    from awair.lmbda import deploy

    deploy.copy_lambda_handler(tmp_path, 'source')
    assert (tmp_path / 'lambda_function.py').read_bytes() == (Path(deploy.__file__).parent / 'updater.py').read_bytes()


def test_local_updater_test_never_uses_remote_objects(monkeypatch, tmp_path):
    from awair import source
    from awair.lmbda import test_updater, updater

    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv('AWAIR_TOKEN', 'test-only')
    monkeypatch.setenv('R2_ENDPOINT_URL', 'https://actual-looking-endpoint')
    monkeypatch.setattr(updater, 'fetch_date_range', lambda **kwargs: 0)

    def remote_forbidden(*args, **kwargs):
        raise RuntimeError('Remote objects must not be used by local test')

    monkeypatch.setattr(source, 'object_client', remote_forbidden)
    result = test_updater.test_updater()
    assert {**result, 'body': {**result['body'], 'timestamp': '<time>'}} == {
        'statusCode': 200, 'body': {'status': 'success', 'records_added': 0, 'timestamp': '<time>'},
    }
    assert sorted((tmp_path / 'tmp').glob('*.parquet')) == []


@pytest.mark.parametrize('scheme', ['s3', 'r2'])
def test_lambda_source_permissions_and_credentials(scheme, monkeypatch, tmp_path):
    cdk = pytest.importorskip('aws_cdk')
    from aws_cdk.assertions import Template

    from awair.lmbda.app import AwairLambdaStack

    # Isolate the external ZIP asset; permission/env assertions use real CDK.
    monkeypatch.setattr(cdk.aws_lambda.Code, 'from_asset', lambda path: cdk.aws_lambda.Code.from_inline('# test asset\n'))
    for name in ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_ENDPOINT_URL']:
        monkeypatch.setenv(name, 'test-only')
    app = cdk.App(outdir=str(tmp_path / 'cdk-out'))
    path = 'r2://awair/source/awair-17617' if scheme == 'r2' else 's3://380nwk/awair-17617'
    stack = AwairLambdaStack(app, f'test-{scheme}', 'test-token', path)
    template = Template.from_stack(stack).to_json()
    roles = [r['Properties'] for r in template['Resources'].values() if r['Type'] == 'AWS::IAM::Role']
    assert len(roles) == 1
    if scheme == 'r2':
        assert roles[0].get('Policies', []) == []
    else:
        assert roles[0]['Policies'] == [{
            'PolicyName': 'S3Access',
            'PolicyDocument': {'Version': '2012-10-17', 'Statement': [
                {'Action': ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'], 'Effect': 'Allow', 'Resource': 'arn:aws:s3:::380nwk/awair-17617/*'},
                {'Action': 's3:ListBucket', 'Effect': 'Allow', 'Resource': 'arn:aws:s3:::380nwk', 'Condition': {'StringLike': {'s3:prefix': ['awair-17617/*']}}},
            ]},
        }]
    functions = [r['Properties'] for r in template['Resources'].values() if r['Type'] == 'AWS::Lambda::Function']
    assert len(functions) == 1
    assert functions[0]['Environment']['Variables'] == {
        'AWAIR_TOKEN': 'test-token', 'AWAIR_DATA_PATH': path, 'AWAIR_VERSION': 'unknown',
        'AWAIR_REFRESH_INTERVAL_MINUTES': '3',
        'R2_ACCESS_KEY_ID': 'test-only', 'R2_SECRET_ACCESS_KEY': 'test-only', 'R2_ENDPOINT_URL': 'test-only',
    }
    assert {key: functions[0][key] for key in ['Runtime', 'MemorySize', 'Timeout', 'ReservedConcurrentExecutions']} == {
        'Runtime': 'python3.12', 'MemorySize': 512, 'Timeout': 300, 'ReservedConcurrentExecutions': 1,
    }


def test_r2_source_rejects_missing_credentials_before_building_assets(monkeypatch, tmp_path):
    cdk = pytest.importorskip('aws_cdk')
    from awair.lmbda.app import AwairLambdaStack

    for name in ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_ENDPOINT_URL']:
        monkeypatch.delenv(name, raising=False)
    app = cdk.App(outdir=str(tmp_path / 'cdk-out'))
    with pytest.raises(ValueError, match='R2 source requires credentials: R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_ENDPOINT_URL'):
        AwairLambdaStack(app, 'test-missing-r2', 'test-token', 'r2://awair/source/awair-17617')

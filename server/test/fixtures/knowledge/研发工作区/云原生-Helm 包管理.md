## Chart、Release 与 Revision：先建立心智模型

Helm 把“一组 Kubernetes 清单、默认配置和元数据”打包成 Chart。理解时抓住三个对象：Chart 是版本化的安装包，Release 是某个命名空间里的一次安装实例，Revision 是该 Release 的第几次安装、升级或回滚。同一个 Chart 可以安装成多个 Release，靠名称、命名空间和 values 区分。

标准 Chart 目录如下：

```text
payment-api/
├── Chart.yaml
├── Chart.lock          # 依赖锁定文件，建议提交 Git
├── values.yaml         # 默认配置
├── values-schema.json  # 可选，但建议用于校验必填项和类型
├── templates/
│   ├── deployment.yaml
│   ├── service.yaml
│   ├── _helpers.tpl    # 命名模板，通常以 _ 开头，不会直接输出
│   └── NOTES.txt
├── charts/             # 依赖下载后的 .tgz 或目录
├── crds/               # 可选，首次安装 CRD 用
└── .helmignore
```

`Chart.yaml` 中最容易混淆的是两个版本：

```yaml
apiVersion: v2
name: payment-api
version: 1.4.0       # Chart 自身版本，必须符合 SemVer
appVersion: "2.8.3"  # 被部署的业务版本，仅作信息记录
type: application
```

修改模板、values 默认值或依赖，都应增加 `version`；只有业务镜像变化、Chart 本身不变时，可以只变化 `appVersion`。Release 的历史默认保存在目标集群的 Secret 中，因此本地删掉 Chart 不会丢历史；但集群重建、相关 Secret 被清理后，`helm history` 就无法作为回滚依据。

## values 与模板：配置如何变成清单

values 的叠加顺序大致是：子 Chart 默认值最低，父 Chart 可以按子 Chart 名称覆盖它，之后是用户通过 `-f` 传入的文件，再之后是 `--set`。同一个 `-f` 多次出现时，后出现的文件优先。`global:` 下的值可以传给所有子 Chart，适合放镜像仓库、环境名这类全局信息。

模板使用 Go template，并附带 Sprig 函数。常用内置对象是 `.Values`、`.Release`、`.Chart`、`.Capabilities` 和 `.Files`。一个 Deployment 片段可以写成：

```yaml
spec:
  replicas: {{ .Values.replicaCount }}
  template:
    spec:
      containers:
        - name: {{ .Chart.Name }}
          image: "{{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}"
          resources:
            {{- toYaml .Values.resources | nindent 12 }}
```

`include` 用于调用 `_helpers.tpl` 中用 `define` 定义的命名模板；`toYaml` 负责序列化，`nindent` 负责缩进和换行，二者几乎总是成对出现。渲染结果应先离线检查：

```bash
helm lint ./payment-api
helm template pay ./payment-api -f values-prod.yaml > render.yaml
```

`helm template` 不连接集群；模板里如果用了 `lookup` 查询集群对象，或者执行 `helm install --dry-run=server`，就需要集群权限，CI 中要明确区分。`values-schema.json` 可以把“生产必须填数据库地址”“副本数必须为整数”变成安装前错误，而不是渲染出一份非法清单。

## 版本、升级与回滚

升级不是重新安装，Helm 会比较新旧清单并更新资源，同时生成新 Revision：

```bash
helm history payment-api -n prod
helm get values payment-api -n prod -a
helm upgrade payment-api ./payment-api -n prod \
  --version 1.4.0 -f values-prod.yaml --wait --timeout 10m
helm rollback payment-api 7 -n prod --wait --timeout 10m
```

生产命令不要依赖旧 values 的隐式复用。`--reuse-values` 表示重用上次 Release 的值并合并本次覆盖，`--reset-values` 表示回到 Chart 内建默认值；内部发布应显式提供完整 `-f` 和 `--version`，再用 `helm get values -a` 核对实际值。

`--wait` 默认超时约 5 分钟，只表示相关资源达到 Helm 可判断的就绪状态，不等于业务健康，仍要依赖探针和监控。`--atomic` 会在失败时自动回滚，`--cleanup-on-fail` 会清理失败本次创建的资源，但二者都不能替代发布前检查。

回滚会生成一个新 Revision，而不是删除历史；默认每个 Release 只保留最近 10 条 Revision，可用 `--history-max` 调整。它也不回滚数据库数据、对象存储内容和外部 DNS。`crds/` 中的 CRD 通常只在首次安装时处理，升级、回滚和卸载不会可靠地替你完成 CRD 演进。

## 依赖管理：锁文件比下载目录更重要

依赖声明在 `Chart.yaml` 中：

```yaml
dependencies:
  - name: redis
    version: 17.11.0
    repository: https://charts.example.com
    condition: redis.enabled
```

两个命令用途不同：`helm dependency update` 按 `Chart.yaml` 重新解析版本、更新 `Chart.lock` 并下载依赖；`helm dependency build` 严格按已有 `Chart.lock` 重建 `charts/`，适合 CI。更新依赖应单独提 PR，日常构建只执行 `build`，否则同一个分支在不同时间可能得到不同依赖。

`condition` 控制依赖是否启用，`tags` 适合成组开关，`import-values` 可把子 Chart 的输出映射到父 Chart 的配置。Helm 不会像 Maven 那样替你做全局依赖仲裁，重复依赖和版本冲突应在父 Chart 中收敛。Helm 3.8 起可使用 OCI 仓库，地址形如 `oci://registry.example.com/charts`，此时没有传统 `index.yaml`，依赖版本更应写精确版本。

## 常见问题与取舍

- **模板过度抽象**：大量 `if`、`include` 和字典拼接会让 values 难以预测。复杂逻辑应收敛到少量 helper，并用三个环境的渲染结果做回归，而不是只检查 YAML 能解析。
- **`--set` 的类型陷阱**：`--set image.tag=1.10` 可能被解析成数值 `1.1`。版本号、长编号和密钥应使用文件、`--set-string`，不要把密钥放在命令行参数里。
- **Helm 与 Kustomize 的取舍**：Helm 适合打包分发、提供默认值和管理依赖；只做少量环境 overlay 时，Kustomize 更直观。同一资源不要同时被两套工具直改，否则差异常来回摆动。
- **回滚的业务边界**：旧代码可能依赖已经删除的数据库字段。数据库迁移应采用“先扩容、再迁移、最后删除”的分阶段方式，不能假设 `helm rollback` 能恢复数据。
- **配置爆炸**：当 values 文件数量增长快于服务数量时，应检查是否把发布流程、密钥和环境差异全部塞进了 Chart。该进 CI 或密钥系统的内容，不要继续堆在模板里。

## 在青岚的实践

研发负责人陈澄牵头统一为 Helm 3.14.x：Chart 放公司 GitLab，发布到 Harbor 的 OCI 仓库；生产由 Argo CD 同步。既要运营公共 SaaS，也要给大客户交付可离线安装的包，所以保留 Helm，而不是全部改成 Kustomize。移动端 BFF 由齐舟维护，也使用同一套 Chart 模板。

内部约定有五条：

1. `values.yaml` 只放安全默认值，环境值拆成 `dev`、`staging`、`prod` 三份文件；生产变更必须走 values PR，禁止在控制台用 `--set` 临时改配置。
2. 普通 API 默认 `requests: 250m/512Mi`、`limits: 1 Core/1Gi`；生产副本数不少于 2，必须配置 readiness、liveness、资源限制和 PDB。镜像禁止使用 `latest`，`appVersion` 与镜像 tag 保持可对应。
3. `Chart.lock` 和 `values-schema.json` 必须提交，`charts/*.tgz` 不提交。陆明维护的 CI 依次执行 `helm lint`、`helm dependency build`、三环境 `helm template`、kubeconform 校验，再执行 `package` 和 `helm push`。
4. 常规回滚是 revert Git 中的 Chart 版本或 values，由 Argo CD 同步。紧急情况下才由交付经理叶航暂停自动同步，核对 `helm history` 和 `helm get values -a` 后执行 `helm rollback`，超时设为 10 分钟，并观察 10 分钟错误率与延迟。每季度演练一次。
5. 大客户专属环境的 values 由钟言和陈澄双人评审；密钥只保存引用，由 External Secrets 在集群内取值。

踩过的坑已经变成准入检查：一次用 `--set image.tag=1.10` 发布，实际渲染成了 `1.1`，现在版本号只允许来自 values 文件；一次依赖更新后没有提交 `Chart.lock`，CI 的 `dependency build` 失败，现在更新依赖必须单独 PR；订单服务曾因删除旧字段后回滚旧版本而查询失败，现在废弃字段至少保留一个版本，删除前观察 7 天。另有一份 staging values 曾明文写入对象存储密钥，已改为秘密引用并完成轮换。

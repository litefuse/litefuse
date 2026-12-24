# Litefuse Web 扩容操作

适用于已运行的 `docker-compose.external.yml`。同版本扩容不用迁移数据库，不用重启 Worker。首次切换会短暂中断，请在维护窗口操作。

## 1. 解压到原部署目录

把 `litefuse-web-scale-simple.zip` 上传到服务器上存放 `docker-compose.external.yml` 和 `.env` 的目录，在该目录执行以下命令。

```sh
unzip litefuse-web-scale-simple.zip
```

## 2. 修改原来的 .env

添加或更新下面两项。用户通过 HTTPS 访问时，把 `http` 改成 `https`。保留其他配置和密钥。

```dotenv
WEB_REPLICAS=2
WEB_PUBLIC_SCHEME=http
```

## 3. 启动并检查

```sh
docker compose -f docker-compose.external.yml -f docs/examples/web-scale/compose.web-scale.yml \
  up -d --wait --wait-timeout 300 litefuse-web web-proxy
```

```sh
docker compose -f docker-compose.external.yml -f docs/examples/web-scale/compose.web-scale.yml ps
curl -fsS 'http://127.0.0.1:3000/api/public/health?failIfDatabaseUnavailable=true'
```

确认 2 个 Web 都显示 `healthy`，`web-proxy` 正在运行，接口返回 `"status":"OK"`。用原网址登录并打开 Traces 页面。

## 以后扩容或缩容

把 `.env` 的 `WEB_REPLICAS` 改成目标数量，例如扩到 4 个填 `4`，缩到 1 个填 `1`。在低峰期重新执行第 3 步，按目标数量检查。

## 切换失败时恢复原部署

```sh
docker compose -f docker-compose.external.yml -f docs/examples/web-scale/compose.web-scale.yml \
  rm -sf web-proxy &&
docker compose -f docker-compose.external.yml \
  up -d --no-deps --scale litefuse-web=1 --wait --wait-timeout 300 litefuse-web
```

## 仅升级版本时执行迁移

扩容配置关闭了自动迁移。以后升级时，备份数据库、暂停写入并准备好新版镜像后，只在一台机器执行一次。失败时停止升级。成功后再按第 3 步启动新版 Web，并同步更新 Worker。

```sh
docker compose -f docker-compose.external.yml -f docs/examples/web-scale/compose.web-scale.yml \
  run --rm --no-deps \
  -e LITEFUSE_AUTO_POSTGRES_MIGRATION_DISABLED=false \
  -e LITEFUSE_AUTO_DORIS_MIGRATION_DISABLED=false \
  litefuse-web /bin/true
```

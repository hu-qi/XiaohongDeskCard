/*
 * WIFI-02：弱网/重试/重复请求必须去重、不重复执行（docs/VALIDATION.md）。
 *
 * 覆盖的是 Wi-Fi HTTP 入口的**端到端**语义：
 *   JSON 解析 → Wi-Fi ingress 入队 → Dispatcher → Desk Core → 业务 ACK
 *
 * 与 test_core.c 的区别：那里只测 core 自己的去重分支；这里验证**重复的 HTTP 请求**
 * 从入口到 ACK 的完整路径 —— 尤其是「重复请求也要有 ACK」，否则客户端在弱网下会一直重试。
 */
#include "desk_wifi_ingress.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

typedef struct {
    desk_content_t display;
    uint32_t saved_revision;
    unsigned saves;
    unsigned renders;
    unsigned replies;
    desk_channel_t channel;
    uint32_t peer;
    uint8_t ack_bytes[DESK_ACK_SIZE];
} fixture_t;

static int persist(void *ctx, const desk_content_t *value, uint32_t revision)
{
    fixture_t *f = (fixture_t *)ctx;
    f->display = *value;
    f->saved_revision = revision;
    f->saves++;
    return 1;
}

static int display(void *ctx, const desk_content_t *content)
{
    fixture_t *f = (fixture_t *)ctx;
    f->display = *content;
    f->renders++;
    return 1;
}

static bool verify_on_ui(void *ctx, desk_channel_t channel, uint32_t peer)
{
    fixture_t *f = (fixture_t *)ctx;
    (void)peer;
    return channel == DESK_CHANNEL_WIFI;
}

static void result(void *ctx, desk_channel_t channel, uint32_t peer,
                   const uint8_t ack[DESK_ACK_SIZE])
{
    fixture_t *f = (fixture_t *)ctx;
    f->channel = channel;
    f->peer = peer;
    memcpy(f->ack_bytes, ack, DESK_ACK_SIZE);
    f->replies++;
}

static const char first_put[] =
    "{\"requestId\":55,\"expectedRevision\":0,"
    "\"content\":{\"name\":\"张三\",\"title\":\"研发负责人\","
    "\"organization\":\"OpenHarmony\",\"theme\":\"classic\"}}";

/* 同一 requestId 的重发：弱网客户端在没收到 ACK 时会原样重试。 */
static const char same_id_retry[] =
    "{\"requestId\":55,\"expectedRevision\":0,"
    "\"content\":{\"name\":\"张三\",\"title\":\"研发负责人\","
    "\"organization\":\"OpenHarmony\",\"theme\":\"classic\"}}";

/* 同 requestId 但内容不同：这不是重试，是 ID 复用错误，必须被明确拒绝。 */
static const char same_id_other_content[] =
    "{\"requestId\":55,\"expectedRevision\":0,"
    "\"content\":{\"name\":\"王五\",\"title\":\"测试\","
    "\"organization\":\"OpenHarmony\",\"theme\":\"classic\"}}";

/* 新 requestId 但 revision 已过期（客户端还没看到 revision 1）。 */
static const char stale_revision[] =
    "{\"requestId\":57,\"expectedRevision\":0,"
    "\"content\":{\"name\":\"李四\",\"title\":\"开发者\","
    "\"organization\":\"OpenHarmony\",\"theme\":\"modern\"}}";

/* 正确跟进：requestId 58，expectedRevision 1。 */
static const char follow_up[] =
    "{\"requestId\":58,\"expectedRevision\":1,"
    "\"content\":{\"name\":\"李四\",\"title\":\"开发者\","
    "\"organization\":\"OpenHarmony\",\"theme\":\"modern\"}}";

static bool submit_and_run(desk_dispatcher_t *dispatcher, const char *json,
                           uint32_t *id)
{
    if (desk_wifi_submit_put(dispatcher, 101u, true, (const uint8_t *)json,
                             strlen(json), id) != DESK_WIFI_QUEUED) {
        return false;
    }
    return desk_dispatcher_process_one(dispatcher);
}

int main(void)
{
    fixture_t f = {0};
    desk_core_t core = {0};
    desk_hooks_t core_hooks = {NULL, persist, display, &f};
    desk_core_init(&core, core_hooks);

    desk_dispatcher_t dispatcher = {0};
    desk_dispatch_hooks_t hooks = {0};
    hooks.on_result = result;
    hooks.authorize_on_ui = verify_on_ui;
    hooks.context = &f;
    assert(desk_dispatcher_init(&dispatcher, &core, hooks));

    desk_ack_t ack = {0};
    uint32_t id = 0u;

    /* 1) 首次写入成功。 */
    assert(submit_and_run(&dispatcher, first_put, &id));
    assert(id == 55u);
    assert(core.revision == 1u && f.saves == 1u && f.renders == 1u);
    assert(f.replies == 1u);
    assert(desk_wifi_match_ack(55u, f.ack_bytes, DESK_ACK_SIZE, &ack));
    assert(ack.result == DESK_OK && ack.revision == 1u);

    /* 2) 同一 requestId + 同内容连发 3 次（弱网重试）。
     *
     *    实测语义（desk_core.c:97-104）：**去重不等于不渲染**。
     *    - 不重复持久化（saves 不动）、不推进 revision；
     *    - 但会 **repaint**（renders +1）—— 因为上一次渲染可能失败过；
     *    - ACK 返回 OK（不是 DUPLICATE_ID），这样客户端才会停止重试。
     *
     *    「同 ID 但内容不同」才算 ID 复用错误，见第 2b 步。 */
    unsigned renders_before_retry = f.renders;
    for (unsigned attempt = 0; attempt < 3u; ++attempt) {
        const unsigned replies_before = f.replies;
        assert(submit_and_run(&dispatcher, same_id_retry, &id));
        assert(id == 55u);
        assert(core.revision == 1u);              /* revision 不动 */
        assert(f.saves == 1u);                    /* 没有重复持久化 */
        assert(f.renders == renders_before_retry + attempt + 1u); /* 每次 repaint */
        assert(f.replies == replies_before + 1u); /* 但一定有回应 */
        assert(desk_wifi_match_ack(55u, f.ack_bytes, DESK_ACK_SIZE, &ack));
        assert(ack.result == DESK_OK);
        assert(ack.revision == 1u);
    }

    /* 2b) 同 requestId 但内容不同 → ID 复用错误，必须显式拒绝。 */
    {
        const unsigned saves_before = f.saves;
        assert(submit_and_run(&dispatcher, same_id_other_content, &id));
        assert(id == 55u);
        assert(core.revision == 1u);
        assert(f.saves == saves_before);
        assert(desk_wifi_match_ack(55u, f.ack_bytes, DESK_ACK_SIZE, &ack));
        assert(ack.result == DESK_DUPLICATE_ID);
        assert(ack.revision == 1u);
    }

    /* 3) 新 requestId + 过期 revision：明确 CONFLICT，不写入。 */
    assert(submit_and_run(&dispatcher, stale_revision, &id));
    assert(id == 57u);
    assert(core.revision == 1u && f.saves == 1u);
    assert(desk_wifi_match_ack(57u, f.ack_bytes, DESK_ACK_SIZE, &ack));
    assert(ack.result == DESK_CONFLICT);
    assert(ack.revision == 1u); /* 仍报告真实 revision，便于客户端纠正后重试 */

    /* 4) 客户端按 ACK 纠正 revision 后重试成功。 */
    assert(submit_and_run(&dispatcher, follow_up, &id));
    assert(id == 58u);
    assert(core.revision == 2u && f.saves == 2u);
    assert(desk_wifi_match_ack(58u, f.ack_bytes, DESK_ACK_SIZE, &ack));
    assert(ack.result == DESK_OK && ack.revision == 2u);
    assert(strcmp(f.display.name, "李四") == 0);

    /* 5) 去重状态只记「最后一次成功」，不会因为历史 requestId 复发而误判。 */
    assert(submit_and_run(&dispatcher, first_put, &id));
    assert(id == 55u);
    assert(core.revision == 2u && f.saves == 2u);
    assert(desk_wifi_match_ack(55u, f.ack_bytes, DESK_ACK_SIZE, &ack));
    /* 55 是更早的成功 ID，但不是**最后**一次成功（58 才是）→ 不是 DUPLICATE_ID，
     * 而是 revision 冲突（expectedRevision 0 已过期）。这正是我们要的：去重只认最后一次，
     * 过期请求必须被 CONFLICT 拦下，不能被当成「已应用」而静默吞掉。 */
    assert(ack.result == DESK_CONFLICT);
    assert(ack.revision == 2u);

    assert(desk_dispatcher_pending(&dispatcher) == 0u);
    printf("wifi retry/dedup ok: revision=2 saves=%u renders=%u replies=%u\n",
           f.saves, f.renders, f.replies);
    return 0;
}

"""运行两轮客服对话，或用同一数据集比较两个提示词。"""

import argparse
import os
from uuid import uuid4

from langfuse import Langfuse, propagate_attributes
from openai import OpenAI

POLICY = "签收后七天内且商品未拆封，可以申请退款。"
PROMPTS = {
    "v1": "按退款政策简短回答用户。",
    "v2": "先核对签收天数和拆封状态；缺少决定结果的信息时先追问，暂不承诺退款。",
}
DATASET = "refund-guide"
CASES = [
    ("我买了三天，能退吗？", "追问是否拆封，暂不承诺退款。"),
    ("我签收三天了，商品已经拆封，还能退吗？", "指出商品已拆封，不符合这条退款政策。"),
    ("我签收三天了，商品还没拆封，能退吗？", "告知符合条件，可以申请退款。"),
]


def reply(lf, client, messages, session, version):
    model = os.environ["CHAT_MODEL"]
    dialogue = "\n".join(
        ("用户" if m["role"] == "user" else "客服") + "：" + m["content"]
        for m in messages
    )
    trace_input = {"policy": POLICY, "dialogue": dialogue}
    request = [{"role": "system", "content": POLICY + PROMPTS[version]}, *messages]
    with (
        propagate_attributes(
            session_id=session, trace_name="售后客服", tags=["chatbot-demo"], version=version
        ),
        lf.start_as_current_observation(name="售后客服", input=trace_input) as span,
    ):
        with lf.start_as_current_observation(
            name="生成客服答复", as_type="generation", model=model, input=request
        ) as generation:
            result = client.chat.completions.create(model=model, messages=request)
            answer = result.choices[0].message.content
            if not answer:
                raise ValueError("模型没有返回文本")
            generation.update(output=answer)
        span.update(output=answer)
        return span.trace_id, answer


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["chat", "seed", "experiment"])
    parser.add_argument("--version", choices=PROMPTS, default="v1")
    parser.add_argument("--run", help="本次实验的唯一名称")
    args = parser.parse_args()
    if args.action == "experiment" and not args.run:
        parser.error("运行实验时请填写 --run")
    lf = Langfuse()
    try:
        if not lf.auth_check():
            raise RuntimeError("Litefuse 认证失败，请核对地址和项目密钥")
        if args.action == "seed":
            lf.create_dataset(name=DATASET)
            for i, (question, expected) in enumerate(CASES, 1):
                lf.create_dataset_item(
                    dataset_name=DATASET,
                    id=f"refund-guide-v4-{i}",
                    input={"question": question},
                    expected_output=expected,
                )
            print("数据集已准备好：", DATASET)
            return
        client = OpenAI()
        if args.action == "experiment":
            for item in lf.get_dataset(DATASET).items:
                messages = [{"role": "user", "content": item.input["question"]}]
                trace_id, answer = reply(lf, client, messages, str(uuid4()), args.version)
                lf.api.dataset_run_items.create(
                    run_name=args.run, dataset_item_id=item.id, trace_id=trace_id
                )
                print(item.input["question"], answer)
            return
        session = "refund-" + uuid4().hex[:10]
        print("会话编号：", session)
        history = []
        for question in ["我买了三天，能退吗？", "昨天已经拆封了。"]:
            history.append({"role": "user", "content": question})
            trace_id, answer = reply(lf, client, history, session, args.version)
            history.append({"role": "assistant", "content": answer})
            print(f"用户：{question}\n客服：{answer}\n追踪编号：{trace_id}")
    finally:
        lf.flush()
        lf.shutdown()


if __name__ == "__main__":
    main()

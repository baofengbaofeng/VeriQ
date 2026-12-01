/**
 * 原始 JSON 数组和字符串数组没有领域标识，编辑器在挂载时为每一行分配私有标记并通过明确的增删操作维护它们；这些标记只进
 * 入 React key 或私有临时查询，不写入持久资源文档。
 */
import { useRef, useState } from "react";

/**
 * 这个钩子只接受首次挂载的行数，不能用后续长度或文本猜测替换关系；调用方在导入、重置及切换数组类型时必须重挂载所属编辑
 * 器，让新文档获得完整的新行生命周期。
 */
export function usePrimitiveRows(initialLength: number) {
    // 重复值、空字符串及持续输入都不参与身份判断，因此编辑文字不会替换输入节点；初始化函数只在数组编辑器创建时运行，不
    // 能在每次 map 时生成随机 key。
    // 标记仅需在当前数组和它的私有查询内唯一；单调序号不复用被删除的标记，也无需逐行申请 UUID。
    const [keys, setKeys] = useState(() => Array.from({ length: initialLength }, (_, index) => String(index)));
    const nextKey = useRef(initialLength);
    const append = () => {
        const key = String(nextKey.current++);
        setKeys((previous) => [...previous, key]);
    };
    const remove = (index: number) => setKeys((previous) => previous.filter((_, position) => position !== index));
    return { keys, append, remove };
}

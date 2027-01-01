import { parseDocument } from 'htmlparser2';

/** 提取 Wiki 正文，跳过导航表格。迭代遍历避免深层 HTML 消耗调用栈。 */
export function wikiText(html) {
    const document = parseDocument(typeof html === 'string' ? html : '');
    const stack = [{ node: document, content: false }];
    const text = [];
    while (stack.length) {
        const { node, content: inherited } = stack.pop();
        const classes = String(node.attribs?.class ?? '').split(/\s+/);
        const content = inherited || (node.name === 'div' && classes.includes('mw-parser-output'));
        if (content && node.name === 'table' && classes.includes('navbox')) continue;
        if (content && node.type === 'text') text.push(node.data);
        for (let i = (node.children?.length ?? 0) - 1; i >= 0; i--) {
            stack.push({ node: node.children[i], content });
        }
    }
    return text.join('').trim();
}

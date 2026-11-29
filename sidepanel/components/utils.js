export function uid() {
  if (globalThis.crypto && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'id-' + Date.now() + '-' + Math.random().toString(36).slice(2);
}

export function normalizeUrl(raw) {
  let value = String(raw == null ? '' : raw).trim();
  if (!value) return '';
  if (!/^https?:\/\//i.test(value)) value = 'https://' + value;
  try {
    const url = new URL(value);
    if (!url.hostname.includes('.') && url.hostname !== 'localhost') return '';
    return url.href;
  } catch (error) {
    return '';
  }
}

const KNOWN_TLD = '(?:com|cn|org|net|io|dev|edu|gov|co|app|xyz|info|me|tv|cc|uk|jp|de|fr|ru|au|ca|sg|hk|tw|top|site|online|tech|store|blog|ai)';

export function looksLikeUrl(query) {
  const value = String(query == null ? '' : query).trim();
  if (!value || /\s/.test(value)) return false;
  if (/^https?:\/\//i.test(value)) return true;
  return new RegExp('^(?:[a-z0-9-]+\\.)+' + KNOWN_TLD + '(?:/|$)', 'i').test(value);
}

export function debounce(fn, wait = 150) {
  let timer = null;
  const wrapped = (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, wait);
  };
  wrapped.cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  return wrapped;
}

// 常用汉字拼音表：用于中文标题的拼音/首字母搜索（不是完整字典，未知字按原字处理）
const PINYIN = {
  '阿': 'a', '爱': 'ai', '安': 'an', '吧': 'ba', '白': 'bai', '百': 'bai', '包': 'bao', '宝': 'bao',
  '备': 'bei', '本': 'ben', '必': 'bi', '笔': 'bi', '编': 'bian', '表': 'biao', '别': 'bie', '博': 'bo',
  '不': 'bu', '部': 'bu', '财': 'cai', '藏': 'cang', '测': 'ce', '策': 'ce', '册': 'ce', '层': 'ceng',
  '场': 'chang', '畅': 'chang', '超': 'chao', '车': 'che', '成': 'cheng', '城': 'cheng', '程': 'cheng',
  '传': 'chuan', '创': 'chuang', '春': 'chun', '词': 'ci', '次': 'ci', '从': 'cong', '存': 'cun',
  '大': 'da', '代': 'dai', '带': 'dai', '单': 'dan', '但': 'dan', '道': 'dao', '的': 'de', '登': 'deng',
  '等': 'deng', '地': 'di', '第': 'di', '点': 'dian', '店': 'dian', '订': 'ding', '东': 'dong', '动': 'dong',
  '都': 'dou', '豆': 'dou', '抖': 'dou', '读': 'du', '度': 'du', '端': 'duan', '段': 'duan', '对': 'dui',
  '多': 'duo', '额': 'e', '而': 'er', '发': 'fa', '法': 'fa', '翻': 'fan', '方': 'fang', '房': 'fang',
  '放': 'fang', '非': 'fei', '分': 'fen', '服': 'fu', '付': 'fu', '复': 'fu', '改': 'gai',
  '盖': 'gai', '感': 'gan', '高': 'gao', '歌': 'ge', '个': 'ge', '各': 'ge', '给': 'gei', '跟': 'gen',
  '工': 'gong', '公': 'gong', '共': 'gong', '购': 'gou', '故': 'gu', '股': 'gu', '关': 'guan', '管': 'guan',
  '光': 'guang', '广': 'guang', '归': 'gui', '规': 'gui', '国': 'guo', '果': 'guo', '好': 'hao', '和': 'he',
  '何': 'he', '黑': 'hei', '红': 'hong', '后': 'hou', '忽': 'hu', '湖': 'hu', '互': 'hu', '花': 'hua',
  '画': 'hua', '话': 'hua', '欢': 'huan', '换': 'huan', '黄': 'huang', '会': 'hui', '惠': 'hui', '活': 'huo',
  '或': 'huo', '基': 'ji', '集': 'ji', '几': 'ji', '计': 'ji', '记': 'ji', '价': 'jia', '间': 'jian',
  '件': 'jian', '健': 'jian', '建': 'jian', '交': 'jiao', '教': 'jiao', '节': 'jie', '结': 'jie', '解': 'jie',
  '金': 'jin', '近': 'jin', '京': 'jing', '经': 'jing', '精': 'jing', '镜': 'jing', '九': 'jiu', '酒': 'jiu',
  '旧': 'jiu', '举': 'ju', '据': 'ju', '具': 'ju', '卡': 'ka', '开': 'kai', '看': 'kan', '康': 'kang',
  '考': 'kao', '科': 'ke', '可': 'ke', '克': 'ke', '客': 'ke', '课': 'ke', '空': 'kong', '控': 'kong',
  '口': 'kou', '扣': 'kou', '快': 'kuai', '宽': 'kuan', '框': 'kuang', '类': 'lei', '历': 'li', '里': 'li',
  '理': 'li', '力': 'li', '立': 'li', '联': 'lian', '连': 'lian', '链': 'lian', '聊': 'liao', '了': 'le',
  '列': 'lie', '邻': 'lin', '临': 'lin', '领': 'ling', '另': 'ling', '浏': 'liu', '流': 'liu', '录': 'lu',
  '旅': 'lv', '论': 'lun', '罗': 'luo', '逻': 'luo', '落': 'luo', '满': 'man', '漫': 'man', '猫': 'mao',
  '没': 'mei', '美': 'mei', '门': 'men', '密': 'mi', '秒': 'miao', '民': 'min', '明': 'ming', '名': 'ming',
  '模': 'mo', '默': 'mo', '母': 'mu', '目': 'mu', '内': 'nei', '能': 'neng', '你': 'ni', '年': 'nian',
  '鸟': 'niao', '宁': 'ning', '牛': 'niu', '农': 'nong', '排': 'pai', '盘': 'pan', '频': 'pin', '品': 'pin',
  '平': 'ping', '评': 'ping', '普': 'pu', '期': 'qi', '器': 'qi', '气': 'qi', '钱': 'qian', '前': 'qian',
  '签': 'qian', '强': 'qiang', '桥': 'qiao', '巧': 'qiao', '亲': 'qin', '轻': 'qing', '清': 'qing', '擎': 'qing',
  '情': 'qing', '秋': 'qiu', '求': 'qiu', '取': 'qu', '去': 'qu', '全': 'quan', '权': 'quan', '群': 'qun',
  '然': 'ran', '人': 'ren', '认': 'ren', '日': 'ri', '软': 'ruan', '赛': 'sai', '三': 'san', '色': 'se',
  '商': 'shang', '上': 'shang', '社': 'she', '设': 'she', '深': 'shen', '生': 'sheng', '声': 'sheng', '十': 'shi',
  '时': 'shi', '识': 'shi', '使': 'shi', '事': 'shi', '视': 'shi', '试': 'shi', '收': 'shou', '首': 'shou',
  '书': 'shu', '输': 'shu', '数': 'shu', '双': 'shuang', '水': 'shui', '说': 'shuo', '私': 'si', '司': 'si',
  '四': 'si', '送': 'song', '搜': 'sou', '素': 'su', '算': 'suan', '随': 'sui', '所': 'suo', '索': 'suo',
  '他': 'ta', '她': 'ta', '它': 'ta', '台': 'tai', '天': 'tian', '条': 'tiao', '贴': 'tie', '听': 'ting',
  '通': 'tong', '同': 'tong', '图': 'tu', '土': 'tu', '推': 'tui', '外': 'wai', '玩': 'wan', '网': 'wang',
  '往': 'wang', '忘': 'wang', '微': 'wei', '为': 'wei', '文': 'wen', '问': 'wen', '我': 'wo', '无': 'wu',
  '物': 'wu', '务': 'wu', '戏': 'xi', '系': 'xi', '细': 'xi', '下': 'xia', '夏': 'xia', '现': 'xian',
  '线': 'xian', '限': 'xian', '箱': 'xiang', '项': 'xiang', '小': 'xiao', '笑': 'xiao', '效': 'xiao',
  '新': 'xin', '心': 'xin', '信': 'xin', '星': 'xing', '行': 'xing', '形': 'xing', '兄': 'xiong', '修': 'xiu',
  '学': 'xue', '雪': 'xue', '寻': 'xun', '讯': 'xun', '迅': 'xun', '压': 'ya', '研': 'yan', '演': 'yan',
  '验': 'yan', '药': 'yao', '要': 'yao', '业': 'ye', '页': 'ye', '易': 'yi', '医': 'yi', '音': 'yin',
  '银': 'yin', '引': 'yin', '应': 'ying', '影': 'ying', '硬': 'ying', '用': 'yong', '友': 'you', '有': 'you',
  '邮': 'you', '游': 'you', '语': 'yu', '预': 'yu', '元': 'yuan', '员': 'yuan', '院': 'yuan', '云': 'yun',
  '运': 'yun', '在': 'zai', '咱': 'zan', '站': 'zhan', '章': 'zhang', '账': 'zhang', '找': 'zhao', '照': 'zhao',
  '者': 'zhe', '这': 'zhe', '折': 'zhe', '真': 'zhen', '证': 'zheng', '政': 'zheng', '知': 'zhi', '支': 'zhi',
  '只': 'zhi', '值': 'zhi', '职': 'zhi', '置': 'zhi', '中': 'zhong', '主': 'zhu', '注': 'zhu', '专': 'zhuan',
  '转': 'zhuan', '装': 'zhuang', '状': 'zhuang', '追': 'zhui', '准': 'zhun', '资': 'zi', '字': 'zi',
  '自': 'zi', '宗': 'zong', '总': 'zong', '组': 'zu', '最': 'zui', '作': 'zuo', '坐': 'zuo', '左': 'zuo',
  '乐': 'yue', '并': 'bing',
};

function pinyinOf(text) {
  let out = '';
  for (const ch of String(text == null ? '' : text)) {
    const pinyin = PINYIN[ch];
    if (pinyin) out += pinyin + ' ' + pinyin.charAt(0) + ' ';
    else out += ch + ' ';
  }
  return out.toLowerCase();
}

export function matchesQuery(item, tokens) {
  if (!tokens.length) return true;
  const title = String((item && item.title) || '');
  const url = String((item && item.url) || '');
  const plain = (title + ' ' + url).toLowerCase();
  const pinyin = pinyinOf(title) + ' ' + plain;
  return tokens.every((token) => plain.includes(token) || pinyin.includes(token));
}

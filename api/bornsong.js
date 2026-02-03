export default async function handler(req, res) {
  // --- CORS Headers: อนุญาตให้เว็บอื่นเรียกใช้ API นี้ได้ ---
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  // ตอบกลับทันทีสำหรับ OPTIONS request
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  try {
    // --- ดึงค่า Environment Variables ของ Bornsong ---
    // ต้องไปตั้งค่าใน Vercel ให้ชื่อตรงกันเป๊ะๆ นะครับ
    const accessToken = process.env.BORNSONG_ACCESS_TOKEN;
    const adAccountId = process.env.BORNSONG_AD_ACCOUNT_ID;

    // ตรวจสอบว่ามี Token และ ID ครบถ้วน
    if (!accessToken || !adAccountId) {
      return res.status(500).json({ success: false, error: 'Missing Bornsong environment variables' });
    }

    // --- ส่วนการทำงานหลัก (Logic) ---
    const { since, until } = req.query;
    
    // Helpers
    const convertDateFormat = (dateStr) => {
      if (!dateStr) return null;
      const parts = dateStr.split('-');
      return `${parts[2]}-${parts[1]}-${parts[0]}`; // แปลง DD-MM-YYYY เป็น YYYY-MM-DD
    };
    const getUTCDateString = (date) => date.toISOString().split('T')[0];
    const getPurchases = (actions) => {
        if (!actions) return 0;
        const purchaseAction = actions.find(a => a.action_type === 'omni_purchase' || a.action_type === 'purchase');
        return purchaseAction ? parseInt(purchaseAction.value) : 0;
    };
    const getMessagingConversations = (actions) => {
        if (!actions) return 0;
        const messageAction = actions.find(a => a.action_type === 'onsite_conversion.messaging_conversation_started_7d');
        return messageAction ? parseInt(messageAction.value) : 0;
    };

    // ตั้งค่าช่วงวันที่
    const today = new Date();
    // Facebook API นับย้อนหลัง 29 วันจะได้ข้อมูล 30 วัน (รวมวันนี้)
    const thirtyDaysAgo = new Date(new Date().setDate(today.getDate() - 29));
    const dateStart = since ? convertDateFormat(since) : getUTCDateString(thirtyDaysAgo);
    const dateStop = until ? convertDateFormat(until) : getUTCDateString(today);
    
    // เข้ารหัส time_range
    const timeRange = encodeURIComponent(JSON.stringify({ since: dateStart, until: dateStop }));
    const insightFields = 'spend,impressions,clicks,ctr,cpc,cpm,actions';

    // --- 1. ดึงข้อมูลสรุปยอดรวม (Totals) ---
    const totalInsightsUrl = `https://graph.facebook.com/v19.0/${adAccountId}/insights?access_token=${accessToken}&fields=${insightFields}&time_range=${timeRange}&level=account`;
    const totalInsightsResponse = await fetch(totalInsightsUrl);
    const totalInsightsData = await totalInsightsResponse.json();
    
    if (totalInsightsData.error) {
        throw new Error(`FB API Error: ${totalInsightsData.error.message}`);
    }

    const totals = totalInsightsData.data?.[0] || {};
    
    // --- 2. ดึงข้อมูลรายวันสำหรับกราฟ ---
    const dailyInsightsUrl = `https://graph.facebook.com/v19.0/${adAccountId}/insights?access_token=${accessToken}&fields=spend&time_range=${timeRange}&level=account&time_increment=1`;
    const dailyInsightsResponse = await fetch(dailyInsightsUrl);
    const dailyInsightsData = await dailyInsightsResponse.json();
    const dailySpend = (dailyInsightsData.data || []).map(d => ({ date: d.date_start, spend: parseFloat(d.spend || 0) }));

    // --- 3. ดึงข้อมูลแคมเปญและโฆษณา ---
    const campaignsResponse = await fetch(`https://graph.facebook.com/v19.0/${adAccountId}/campaigns?access_token=${accessToken}&fields=id,name,status&limit=100`);
    const campaignsData = await campaignsResponse.json();
    const campaigns = campaignsData.data || [];

    const campaignsWithDetails = await Promise.all(
      campaigns.map(async (campaign) => {
        const adsUrl = `https://graph.facebook.com/v19.0/${campaign.id}/ads?access_token=${accessToken}&fields=name,adcreatives{thumbnail_url},insights.time_range(${timeRange}){${insightFields}}&limit=50`;
        const adsDataResponse = await fetch(adsUrl);
        const adsData = await adsDataResponse.json();
        
        const adsWithDetails = (adsData.data || []).map(ad => {
          const insight = ad.insights?.data?.[0];
          return {
            id: ad.id,
            name: ad.name,
            thumbnail_url: ad.adcreatives?.data[0]?.thumbnail_url || 'https://placehold.co/120x120/0d0c1d/a0a0b0?text=No+Image',
            insights: {
              spend: parseFloat(insight?.spend || 0),
              impressions: parseInt(insight?.impressions || 0),
              cpm: parseFloat(insight?.cpm || 0),
              purchases: getPurchases(insight?.actions),
              messaging_conversations: getMessagingConversations(insight?.actions),
            }
          };
        });

        // คำนวณยอดรวมของ Campaign จาก Ad
        const campaignInsights = adsWithDetails.reduce((acc, ad) => {
            acc.spend += ad.insights.spend;
            acc.impressions += ad.insights.impressions;
            acc.purchases += ad.insights.purchases;
            acc.messaging_conversations += ad.insights.messaging_conversations;
            return acc;
        }, { spend: 0, impressions: 0, purchases: 0, messaging_conversations: 0 });

        campaignInsights.cpm = campaignInsights.impressions > 0 ? (campaignInsights.spend / campaignInsights.impressions) * 1000 : 0;

        return { ...campaign, insights: campaignInsights, ads: adsWithDetails };
      })
    );

    // ส่งข้อมูลกลับ
    res.status(200).json({
      success: true,
      totals: {
        spend: parseFloat(totals.spend || 0),
        impressions: parseInt(totals.impressions || 0),
        clicks: parseInt(totals.clicks || 0),
        purchases: getPurchases(totals.actions),
        messaging_conversations: getMessagingConversations(totals.actions),
        ctr: parseFloat(totals.ctr || 0),
        cpc: parseFloat(totals.cpc || 0),
        cpm: parseFloat(totals.cpm || 0),
      },
      data: { 
        campaigns: campaignsWithDetails,
        dailySpend: dailySpend
      }
    });

  } catch (error) {
    console.error('API Error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
}

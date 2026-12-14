import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { ServiceCard } from '../components/ServiceCard'
import { SEO } from '../components/SEO'
import { ContactCTA } from '../components/ContactCTA'
import { supabase } from '../lib/supabase'
import { getServiceIcon } from '../lib/serviceIcons'
import { servicesPage } from '../data/pagesContent'

interface Service {
  id: string
  slug: string
  title: string
  icon: string
  short_description: string
  price_info: string
  image: string | null
}

export const Services = () => {
  const [services, setServices] = useState<Service[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    const fetchServices = async () => {
      if (!supabase) return
      
      try {
        const { data, error } = await supabase
          .from('services')
          .select('*')
          .eq('is_active', true)
          .order('order_index', { ascending: true })

        if (error) throw error

        if (data) {
          setServices(data as Service[])
        }
      } catch (error) {
        console.error('Erreur chargement services:', error)
      } finally {
        setLoading(false)
      }
    }

    fetchServices()
  }, [])

  const getIcon = getServiceIcon

  return (
    <>
      <SEO
        title="Nos services d'électricité dans l'Oise"
        description="Tous les services de RPLB Électricité dans l'Oise : installation électrique neuve, rénovation, dépannage, mise aux normes, domotique, climatisation, alarme et borne de recharge. Devis gratuit."
        keywords="services électricité, installation électrique, dépannage, rénovation, domotique, Oise"
      />

      <div className="bg-gradient-to-r from-primary to-primary-dark text-white py-16">
        <div className="container mx-auto px-4 text-center">
          <h1 className="text-4xl md:text-5xl font-bold mb-4">
            {servicesPage.h1}
          </h1>
          <p className="text-xl text-gray-100 max-w-2xl mx-auto">
            {servicesPage.intro}
          </p>
        </div>
      </div>

      <section className="py-16 bg-white">
        <div className="container mx-auto px-4">
          {loading ? (
            <div className="text-center py-12">Chargement...</div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-8">
              {services.map((service) => {
                const Icon = getIcon(service.icon)
                return (
                  <ServiceCard
                    key={service.id}
                    id={service.id}
                    slug={service.slug}
                    title={service.title}
                    icon={Icon}
                    shortDescription={service.short_description}
                    priceInfo={service.price_info}
                    image={service.image || undefined}
                  />
                )
              })}
            </div>
          )}
          <p className="mt-12 text-center text-gray-700 max-w-2xl mx-auto">
            {servicesPage.cityLink.before}
            <Link
              to={`/electricien/${servicesPage.cityLink.slug}`}
              className="text-primary font-semibold underline hover:text-primary-dark"
            >
              {servicesPage.cityLink.anchor}
            </Link>
            {servicesPage.cityLink.after}
          </p>
        </div>
      </section>

      <ContactCTA />
    </>
  )
}

